import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { afterEach, beforeEach, describe, it, expect, vi } from 'vitest'
import base from '../app.json'
import eas from '../eas.json'
import { ACCOUNT_ORIGIN } from '../src/account/client'

const require = createRequire(import.meta.url)
const load = () => { delete require.cache[require.resolve('../app.config.js')]; return require('../app.config.js') as (a: { config: typeof base.expo }) => any }
const plugin = require('./with-ios-notify.js') as {
  TARGET: string; SHARED_GROUP: string
  mainKeychainGroups(bundleId: string): string[]; extensionKeychainGroups(): string[]
  entitlementsPlist(deliveryGroup?: string): string; infoPlist(v: { version: string; build: string; deliveryGroup?: string }): string
}
const accountEnvKeys = ['TENDHEARTH_ACCOUNT_ENABLED', 'TENDHEARTH_ACCOUNT_ORIGIN', 'TENDHEARTH_UITESTS', 'TENDHEARTH_LIVE_UPDATE'] as const
const envKeys = ['TENDHEARTH_APNS_ENV', 'APPLE_TEAM_ID', 'GOOGLE_SERVICES_JSON', ...accountEnvKeys] as const
const saved = Object.fromEntries(envKeys.map(k => [k, process.env[k]]))

// 裁决 C8:本机有 apps/app/google-services.json(不进 git)时测试也得过 ⇒ 桩掉它的存在性检查。
const fs = require('fs') as typeof import('fs')
const realExists = fs.existsSync
beforeEach(() => {
  for (const k of accountEnvKeys) delete process.env[k]
  vi.spyOn(fs, 'existsSync').mockImplementation(p => (String(p).endsWith('google-services.json') ? false : realExists(p)))
})
afterEach(() => {
  vi.restoreAllMocks()
  for (const k of envKeys) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k] }
})

describe('app.config.js', () => {
  it('默认:开发 APNs、团队 9Y6JAPDP7A 的共享钥匙串组;钥匙串组只由 with-ios-notify 声明(裁决 C7)', () => {
    for (const k of envKeys) delete process.env[k]
    const c = load()({ config: base.expo })
    expect(c.extra.apnsEnv).toBe('development')
    expect(c.extra.keychainGroup).toBe('9Y6JAPDP7A.com.tendhearth.app.shared')
    expect(c.ios.appleTeamId).toBe('9Y6JAPDP7A')
    expect(c.ios.entitlements?.['keychain-access-groups']).toBeUndefined()
    expect(c.plugins).toContainEqual(['expo-notifications', expect.objectContaining({ mode: 'development' })])
    expect(c.plugins).toContainEqual(['./plugins/with-ios-notify', { teamId: '9Y6JAPDP7A' }])
    expect(c.plugins).toContain('./plugins/with-android-push')
    expect(c.plugins).toContain('./plugins/with-ios-scene')
    expect(c.plugins).toContainEqual(['./plugins/with-app-links', { dev: true }])
    expect(c.android.intentFilters).toEqual(require('./with-app-links.js').androidIntentFilters(true))
    expect(c.ios.associatedDomains).toBeUndefined()   // 关联域名只由插件写(与钥匙串组同一约定)
    expect(c.android.googleServicesFile).toBeUndefined()
    // 分享给 CC(2026-10-18):第二个扩展是分享扩展,只带 App Group;expo-share-intent 插件按同名找到它,只合并 entitlements(plugins/share-intent.test.ts)
    expect(c.extra.eas.build.experimental.ios.appExtensions).toEqual([{
      targetName: 'TendhearthNotify', bundleIdentifier: 'com.tendhearth.app.notify',
      entitlements: { 'keychain-access-groups': ['$(AppIdentifierPrefix)com.tendhearth.app.shared'] },
    }, {
      targetName: 'TendhearthCC', bundleIdentifier: 'com.tendhearth.app.share',
      entitlements: { 'com.apple.security.application-groups': ['group.com.tendhearth.app'] },
    }])
    expect(c.plugins).toContainEqual(['expo-share-intent', require('./share-intent.js').shareIntentParams('com.tendhearth.app')])
  })
  it('TENDHEARTH_APNS_ENV=production(TestFlight / 商店);GOOGLE_SERVICES_JSON 指到文件', () => {
    process.env.TENDHEARTH_APNS_ENV = 'production'
    process.env.GOOGLE_SERVICES_JSON = '/tmp/gs.json'
    const c = load()({ config: base.expo })
    expect(c.extra.apnsEnv).toBe('production')
    expect(c.plugins).toContainEqual(['expo-notifications', expect.objectContaining({ mode: 'production' })])
    expect(c.android.googleServicesFile).toBe('/tmp/gs.json')
    expect(c.plugins).toContainEqual(['./plugins/with-app-links', { dev: false }])
    expect(c.android.intentFilters).toEqual(require('./with-app-links.js').androidIntentFilters(false))
  })
  it('热更新:平常的包不开;TestFlight 那条线才开,而且一定带着证书;别的地址只给模拟器验收', () => {
    expect(load()({ config: base.expo }).updates).toEqual({ enabled: false })
    process.env.TENDHEARTH_APNS_ENV = 'production'
    process.env.TENDHEARTH_LIVE_UPDATE = 'ios'
    const c = load()({ config: base.expo })
    expect(c.updates).toEqual({ url: `https://dl.tendhearth.com/app/ios/${c.runtimeVersion}/manifest`, codeSigningCertificate: './certs/app-update.pem', codeSigningMetadata: { keyid: 'main', alg: 'rsa-v1_5-sha256' } })
    process.env.TENDHEARTH_LIVE_UPDATE = 'http://127.0.0.1:9000/manifest'
    expect(() => load()({ config: base.expo })).toThrow('TENDHEARTH_LIVE_UPDATE')
    process.env.TENDHEARTH_UITESTS = '1'
    expect(load()({ config: base.expo }).updates.url).toBe('http://127.0.0.1:9000/manifest')
  })
  it.each(['https://account-staging.tendhearth.com', 'http://127.0.0.1:9000'])('发布构建拒绝非生产账号源 %s', origin => {
    process.env.TENDHEARTH_APNS_ENV = 'production'
    process.env.TENDHEARTH_ACCOUNT_ORIGIN = origin
    expect(() => load()({ config: base.expo })).toThrow(/TENDHEARTH_ACCOUNT_ORIGIN/)
  })
  it('发布构建接受显式生产账号源', () => {
    process.env.TENDHEARTH_APNS_ENV = 'production'
    process.env.TENDHEARTH_ACCOUNT_ORIGIN = ACCOUNT_ORIGIN
    expect(load()({ config: base.expo }).extra.accountOrigin).toBe(ACCOUNT_ORIGIN)
  })
  it('开发与显式验收构建仍可使用测试账号源', () => {
    process.env.TENDHEARTH_APNS_ENV = 'development'
    process.env.TENDHEARTH_ACCOUNT_ORIGIN = 'https://account-staging.tendhearth.com'
    expect(load()({ config: base.expo }).extra.accountOrigin).toBe('https://account-staging.tendhearth.com')
    process.env.TENDHEARTH_APNS_ENV = 'production'
    process.env.TENDHEARTH_UITESTS = '1'
    process.env.TENDHEARTH_ACCOUNT_ORIGIN = 'http://127.0.0.1:9000'
    expect(load()({ config: base.expo }).extra).toMatchObject({ accountOrigin: 'http://127.0.0.1:9000', e2eBuild: true })
  })
  it('显式开启多电脑时给通知扩展配置送达记录的 App Group', () => {
    process.env.TENDHEARTH_ACCOUNT_ENABLED = '1'
    const { extra } = load()({ config: base.expo })
    expect(extra.accountEnabled).toBe(true)
    expect(extra.pushDeliveryGroup).toBe('group.com.tendhearth.app')
    expect(extra.eas.build.experimental.ios.appExtensions[0].entitlements).toMatchObject({
      'keychain-access-groups': ['$(AppIdentifierPrefix)com.tendhearth.app.shared'],
      'com.apple.security.application-groups': [extra.pushDeliveryGroup],
    })
    expect(plugin.entitlementsPlist(extra.pushDeliveryGroup)).toContain('<string>group.com.tendhearth.app</string>')
    expect(plugin.infoPlist({ version: '1.0.0', build: '1', deliveryGroup: extra.pushDeliveryGroup })).toContain('<key>TendhearthPushDeliveryGroup</key><string>group.com.tendhearth.app</string>')
  })
  it.each([
    ['普通发布', { TENDHEARTH_APNS_ENV: 'production' }],
    ['EAS production', eas.build.production.env],
    ['显式开启账号的发布构建', { TENDHEARTH_APNS_ENV: 'production', TENDHEARTH_ACCOUNT_ENABLED: '1' }],
  ] as const)('%s默认开启账号时，隐私页必须更新无账号声明', (_, env) => {
    for (const [key, value] of Object.entries(env)) vi.stubEnv(key, value)
    try {
      const { extra } = load()({ config: base.expo })
      if (extra.accountEnabled === true) {
        const privacy = readFileSync(new URL('../web/privacy/index.html', import.meta.url), 'utf8')
        expect(/App\s*没有账号|There is no account/i.test(privacy), '公开开启 App 账号前须更新隐私说明').toBe(false)
      }
    } finally {
      vi.unstubAllEnvs()
    }
  })
  it('本地有 apps/app/google-services.json(主人放的,不进 git)⇒ 用它;环境变量优先', () => {
    for (const k of envKeys) delete process.env[k]
    vi.mocked(fs.existsSync).mockImplementation(p => (String(p).endsWith('google-services.json') ? true : realExists(p)))
    expect(load()({ config: base.expo }).android.googleServicesFile).toBe('./google-services.json')
    process.env.GOOGLE_SERVICES_JSON = '/tmp/gs.json'
    expect(load()({ config: base.expo }).android.googleServicesFile).toBe('/tmp/gs.json')
  })
  it('APPLE_TEAM_ID 换团队 ⇒ 共享组与插件参数跟着换', () => {
    process.env.APPLE_TEAM_ID = 'ABCDE12345'
    const c = load()({ config: base.expo })
    expect(c.extra.keychainGroup).toBe('ABCDE12345.com.tendhearth.app.shared')
    expect(c.plugins).toContainEqual(['./plugins/with-ios-notify', { teamId: 'ABCDE12345' }])
  })
  it('app.json 里原有的插件都还在', () => {
    const c = load()({ config: base.expo })
    for (const p of base.expo.plugins) expect(c.plugins).toContainEqual(p)
  })
  it('iOS 权限说明 en 与 zh-Hans 同时存在、键一致(计划 3 裁决:只有 zh 会把 en-GB 用户翻成中文)', () => {
    const c = load()({ config: base.expo })
    expect(Object.keys(c.locales).sort()).toEqual(['en', 'zh-Hans'])
    const en = require('../locales/en.json'), zh = require('../locales/zh-Hans.json')
    expect(Object.keys(zh).sort()).toEqual(Object.keys(en).sort())
    const cam = base.expo.plugins.find((p: unknown) => Array.isArray(p) && p[0] === 'expo-camera') as [string, { cameraPermission: string }]
    expect(en.NSCameraUsageDescription).toBe(cam[1].cameraPermission)
  })
  it('麦克风(按住说话,2026-10-18):三个插件给同一句说明、没有一个写 false(false 会删掉 iOS 说明 / 在安卓屏蔽 RECORD_AUDIO);不开后台录放', () => {
    const en = require('../locales/en.json'), zh = require('../locales/zh-Hans.json')
    expect(en.NSMicrophoneUsageDescription).toMatch(/only while you hold the talk button/)
    expect(zh.NSMicrophoneUsageDescription).toContain('按住说话')
    const opts = (name: string) => (base.expo.plugins.find((p: unknown) => Array.isArray(p) && p[0] === name) as [string, Record<string, unknown>])[1]
    for (const name of ['expo-camera', 'expo-image-picker', 'expo-audio']) expect(opts(name).microphonePermission, name).toBe(en.NSMicrophoneUsageDescription)
    expect(opts('expo-audio')).toMatchObject({ recordAudioAndroid: true, enableBackgroundPlayback: false, enableBackgroundRecording: false })
    expect(opts('expo-camera').recordAudioAndroid).toBe(false)
  })
})

describe('with-ios-notify(钥匙串组的唯一来源)', () => {
  it('主 app:自己的组排第一,再是共享组;扩展只有共享组', () => {
    expect(plugin.TARGET).toBe('TendhearthNotify')
    expect(plugin.SHARED_GROUP).toBe('com.tendhearth.app.shared')
    expect(plugin.mainKeychainGroups('com.tendhearth.app')).toEqual(['$(AppIdentifierPrefix)com.tendhearth.app', '$(AppIdentifierPrefix)com.tendhearth.app.shared'])
    expect(plugin.extensionKeychainGroups()).toEqual(['$(AppIdentifierPrefix)com.tendhearth.app.shared'])
  })
  it('扩展的 entitlements 只有共享组;Info.plist 是通知服务扩展点、版本号跟 app', () => {
    const ent = plugin.entitlementsPlist()
    expect(ent).toContain('<key>keychain-access-groups</key>')
    expect(ent.match(/<string>/g)).toHaveLength(1)
    expect(ent).toContain('<string>$(AppIdentifierPrefix)com.tendhearth.app.shared</string>')
    const info = plugin.infoPlist({ version: '1.2.3', build: '45' })
    expect(info).toContain('<string>com.apple.usernotifications.service</string>')
    expect(info).toContain('<string>$(PRODUCT_MODULE_NAME).NotificationService</string>')
    expect(info).toContain('<key>CFBundleShortVersionString</key><string>1.2.3</string>')
    expect(info).toContain('<key>CFBundleVersion</key><string>45</string>')
  })
  it('插件的 entitlements mod 给主 app 写两个组(保留已有键)', async () => {
    const withIosNotify = require('./with-ios-notify.js') as (c: object, o: { teamId: string }) => { mods: { ios: { entitlements: (c: object) => Promise<{ modResults: Record<string, unknown> }> } } }
    const c = withIosNotify({ name: 'T', slug: 't', ios: { bundleIdentifier: 'com.tendhearth.app' } }, { teamId: '9Y6JAPDP7A' })
    const out = await c.mods.ios.entitlements({ modResults: { 'aps-environment': 'development' }, modRequest: { platform: 'ios', modName: 'entitlements', introspect: true } })
    expect(out.modResults).toEqual({
      'aps-environment': 'development',
      'keychain-access-groups': ['$(AppIdentifierPrefix)com.tendhearth.app', '$(AppIdentifierPrefix)com.tendhearth.app.shared'],
    })
  })
})
