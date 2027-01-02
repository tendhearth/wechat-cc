import { createHash, createPublicKey, generateKeyPairSync } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { expect, it } from 'vitest'
import { MANIFEST_TYPE, nativeChanges, nativeSources, signedManifest, updateManifest, verifies } from './app-update-lib'

const pair = () => { const k = generateKeyPairSync('rsa', { modulusLength: 2048 }); return { key: k.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(), cert: k.publicKey.export({ type: 'spki', format: 'pem' }).toString() } }
const TEST = pair()
const files: Record<string, string> = { 'b.hbc': 'js', 'assets/1': 'font', 'assets/2': 'pic', 'assets/3': 'pic' }
const make = () => updateManifest({
  exported: { bundle: 'b.hbc', assets: [{ path: 'assets/1', ext: 'ttf' }, { path: 'assets/2', ext: 'png' }, { path: 'assets/3', ext: 'png' }] },
  read: p => Buffer.from(files[p]!), base: 'https://dl.example/app', runtime: '15', expoClient: { extra: { apnsEnv: 'production' } }, id: 'u', createdAt: '2027-01-02T00:00:00.000Z', commit: 'abc',
})

it('单子里每个文件按内容起名、带得动核对;一样的只传一份', () => {
  const { manifest, files: out } = make()
  const sha = createHash('sha256').update('js')
  expect(manifest.launchAsset).toEqual({ hash: sha.copy().digest('base64url'), key: createHash('md5').update('js').digest('hex'), fileExtension: '.bundle', contentType: 'application/javascript', url: `https://dl.example/app/assets/${sha.digest('hex')}` })
  expect(manifest.assets.map(a => [a.fileExtension, a.contentType])).toEqual([['.ttf', 'font/ttf'], ['.png', 'image/png'], ['.png', 'image/png']])
  expect(out).toHaveLength(3)
  expect(manifest).toMatchObject({ runtimeVersion: '15', extra: { expoClient: { extra: { apnsEnv: 'production' } }, commit: 'abc' } })
})

it('静态文件自己带着签名;改一个字就不认,钥匙不配对就不发', () => {
  const text = signedManifest(make().manifest, TEST.key, TEST.cert), boundary = MANIFEST_TYPE.split('boundary=')[1]!
  expect(text.startsWith(`--${boundary}\r\n`) && text.endsWith(`\r\n--${boundary}--\r\n`)).toBe(true)
  const [head, body] = text.slice(0, -`\r\n--${boundary}--\r\n`.length).split('\r\n\r\n') as [string, string]
  const sig = /expo-signature: sig="([^"]+)", keyid="main", alg="rsa-v1_5-sha256"/.exec(head)![1]!
  expect([verifies(body, sig, TEST.cert), verifies(body.replace('"15"', '"16"'), sig, TEST.cert)]).toEqual([true, false])
  expect(() => signedManifest({}, pair().key, TEST.cert)).toThrow('没有发布')
  const shipped = createPublicKey(readFileSync(new URL('../apps/app/certs/app-update.pem', import.meta.url), 'utf8'))
  expect(shipped.asymmetricKeyType).toBe('rsa')
})

it('原生变没变:依赖升级、改补丁看得出;装法和代号变了不算;算不出来不当没变', () => {
  const at = (dep: string, patch = 'p', runtime = '15') => nativeSources([
    { type: 'dir', filePath: `../../node_modules/.bun/${dep}/node_modules/expo-camera/ios`, hash: null },
    { type: 'contents', id: 'linked', hash: 'x', contents: `"../../node_modules/.bun/${dep}/node_modules/expo-camera"` },
    { type: 'contents', id: 'patches/a', hash: null, contents: patch },
    { type: 'contents', id: 'expoConfig', hash: 'x', contents: `{"url":"https://dl.example/app/ios/${runtime}/manifest"}` },
    { type: 'dir', filePath: 'native', hash: 'n' }, ...(runtime === '16' ? [{ type: 'dir', filePath: 'ios', hash: 'generated' }] : [])])
  const was = at('expo-camera@57.0.6+1c7e46de8125124f')
  expect(nativeChanges(was, at('expo-camera@57.0.6+0000000000000000', 'p', '16'))).toEqual([])
  expect(nativeChanges(was, at('expo-camera@57.0.7+1c7e46de8125124f'))).toEqual(['expo-camera@57.0.6', 'expo-camera@57.0.7', 'linked'])
  expect(nativeChanges(was, at('expo-camera@57.0.6+1c7e46de8125124f', 'q'))).toEqual(['patches/a'])
  expect(() => nativeSources([{ type: 'dir', filePath: 'native', hash: null }])).toThrow('native')
})
