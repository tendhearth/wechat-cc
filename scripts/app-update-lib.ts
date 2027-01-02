import { createHash, createPublicKey, createSign, createVerify } from 'node:crypto'

/** `expo export` 写的 metadata.json 里用得到的那部分。 */
export interface Exported { bundle: string; assets: Array<{ path: string; ext: string }> }
export interface UpdateFile { key: string; type: string; bytes: Uint8Array }

const BOUNDARY = 'tendhearth-app-update'
export const MANIFEST_TYPE = `multipart/mixed; boundary=${BOUNDARY}`
const TYPES: Record<string, string> = { png: 'image/png', jpg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp', svg: 'image/svg+xml', ttf: 'font/ttf', otf: 'font/otf', txt: 'text/plain', json: 'application/json' }
const digest = (b: Uint8Array, how: 'sha256' | 'md5') => createHash(how).update(b)

/** 一次更新要放上去的文件,和说明它们的那张单子。文件名就是内容的校验值:同样的只放一份,放过的不会被改。 */
export function updateManifest(o: { exported: Exported; read(path: string): Uint8Array; base: string; runtime: string; expoClient: unknown; id: string; createdAt: string; commit: string }) {
  const files = new Map<string, UpdateFile>()
  const asset = (path: string, ext: string | null) => {
    const bytes = o.read(path), name = digest(bytes, 'sha256').digest('hex')
    const contentType = ext === null ? 'application/javascript' : TYPES[ext] ?? 'application/octet-stream'
    files.set(name, { key: `assets/${name}`, type: contentType, bytes })
    // key 是 Metro 给资源起的名字(内容的 md5),App 靠它找到图和字体;hash 才是下载后核对用的
    return { hash: digest(bytes, 'sha256').digest('base64url'), key: digest(bytes, 'md5').digest('hex'), fileExtension: ext === null ? '.bundle' : `.${ext}`, contentType, url: `${o.base}/assets/${name}` }
  }
  return {
    manifest: {
      id: o.id, createdAt: o.createdAt, runtimeVersion: o.runtime,
      launchAsset: asset(o.exported.bundle, null), assets: o.exported.assets.map(a => asset(a.path, a.ext)),
      // expoClient:App 里 Constants.expoConfig 读的就是它,少了推送环境、钥匙串组都会变成空的
      metadata: {}, extra: { expoClient: o.expoClient, commit: o.commit },
    },
    files: [...files.values()],
  }
}

/** 签好名的单子,整个是一个静态文件:签名写在分段头里,不靠服务器加响应头。 */
export function signedManifest(manifest: unknown, privateKey: string, certificate: string): string {
  const body = JSON.stringify(manifest)
  const sig = createSign('RSA-SHA256').update(body).sign(privateKey, 'base64')
  if (!verifies(body, sig, certificate)) throw Error('私钥和 apps/app/certs/app-update.pem 不是一对:手机不会认,没有发布')
  return [`--${BOUNDARY}`, 'content-disposition: form-data; name="manifest"', 'content-type: application/json; charset=utf-8',
    `expo-signature: sig="${sig}", keyid="main", alg="rsa-v1_5-sha256"`, '', body, `--${BOUNDARY}--`, ''].join('\r\n')
}

export const verifies = (body: string, sig: string, certificate: string): boolean =>
  createVerify('RSA-SHA256').update(body).verify(createPublicKey(certificate), sig, 'base64')

export interface NativeSource { type: string; filePath?: string; id?: string; hash: string | null; contents?: string | Uint8Array }
/**
 * Expo 列出来的原生来源 → 名字和校验值。两处不照搬它:
 * 依赖装在项目外面的 node_modules/.bun,它**不算校验值也不报错**(hash 空着),改成认目录名里的包名和版本(改过的包另有 patches/);
 * 目录名里 bun 算的那串字、更新地址里的代号,变了不等于原生变了,先去掉。
 */
export function nativeSources(sources: NativeSource[]): Record<string, string> {
  const plain = (text: string) => text.replace(/\+[0-9a-f]{16}(?=\/)/g, '').replace(/(\/app\/ios\/)[^/"]+(?=\/manifest)/g, '$1')
  // 编过包的目录里会有 prebuild 生成的 ios/、android/:它们是从别的来源算出来的,不另算
  return Object.fromEntries(sources.filter(s => s.filePath !== 'ios' && s.filePath !== 'android').map(s => {
    const name = plain(s.filePath ?? s.id ?? ''), pkg = /node_modules\/\.bun\/([^/]+)\/node_modules\//.exec(name)?.[1]
    if (pkg) return [pkg, 'installed']
    if (s.contents !== undefined) return [name, createHash('sha1').update(plain(String(s.contents))).digest('hex')]
    if (!s.hash) throw Error(`这一处没算出校验值,不能当作没变:${name}`)
    return [name, s.hash]
  }).sort(([a], [b]) => (a! < b! ? -1 : 1)) as Array<[string, string]>)
}

/** 原生部分两边差在哪。空 ⇒ 一样,只换界面就行。 */
export function nativeChanges(before: Record<string, string>, now: Record<string, string>): string[] {
  return [...new Set([...Object.keys(before), ...Object.keys(now)])].filter(k => before[k] !== now[k]).sort()
}
