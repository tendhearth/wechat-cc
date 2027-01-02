// app.json 是底;这里只加随构建环境变化的部分(spec §4、§7):
// - TENDHEARTH_APNS_ENV:development(开发构建,沙盒 APNs)/ production(TestFlight、商店、内部分发)——决定 aps-environment 与登记的平台
// - APPLE_TEAM_ID:默认 Nate Gu & Co LLC 的 9Y6JAPDP7A;共享钥匙串组 = <团队>.com.tendhearth.app.shared(src/push/native.ts 读 extra.keychainGroup)
// - GOOGLE_SERVICES_JSON:EAS 的文件型环境变量,或本地 apps/app/google-services.json(都不进 git);没有 ⇒ 安卓拿不到 FCM token(显示「不可用」)
// - 通用链接 / App Links:开发构建(apnsEnv=development)多认 staging 中继(plugins/with-app-links.js)
// - TENDHEARTH_UITESTS=1:加真机验收的 XCUITest target(plugins/with-ios-uitests.js,只给 scripts/device-e2e.ts 用;平常构建没有它)
// - TENDHEARTH_ACCOUNT_ENABLED=1 在发布构建显式打开 App 账号入口。TENDHEARTH_ACCOUNT_ORIGIN 仅在开发与真机验收构建可改源。
// - 分享给 CC:expo-share-intent 的参数与 EAS 扩展登记在 plugins/share-intent.js(iOS 分享扩展 + App Group;安卓 SEND intent-filter)
// - TENDHEARTH_LIVE_UPDATE=ios:这一包会自己换新界面(docs/maintainer/app-live-update.md)。只有 TestFlight 那条线打开;值是更新源的地址时只给模拟器验收用
// keychain-access-groups 只在 plugins/with-ios-notify.js 声明(裁决 C7),这里不写 ios.entitlements。
const fs = require('fs')
const path = require('path')
const { TARGET, SHARED_GROUP, extensionEntitlements } = require('./plugins/with-ios-notify')
const { androidIntentFilters } = require('./plugins/with-app-links')
const share = require('./plugins/share-intent')
const native = require('./native.json')

module.exports = ({ config }) => {
  const team = process.env.APPLE_TEAM_ID || '9Y6JAPDP7A'
  const apnsEnv = process.env.TENDHEARTH_APNS_ENV === 'production' ? 'production' : 'development'
  const dev = apnsEnv !== 'production'
  const e2eBuild = process.env.TENDHEARTH_UITESTS === '1'
  const accountOrigin = process.env.TENDHEARTH_ACCOUNT_ORIGIN
  if (!dev && !e2eBuild && accountOrigin && accountOrigin !== 'https://account.tendhearth.com') {
    throw new Error('TENDHEARTH_ACCOUNT_ORIGIN must be https://account.tendhearth.com for release builds.')
  }
  const localGs = path.join(__dirname, 'google-services.json')
  const gs = process.env.GOOGLE_SERVICES_JSON || (fs.existsSync(localGs) ? './google-services.json' : undefined)
  const bundleId = config.ios.bundleIdentifier
  const accountEnabled = process.env.TENDHEARTH_ACCOUNT_ENABLED === '1' || config.extra?.accountEnabled === true
  const live = process.env.TENDHEARTH_LIVE_UPDATE
  if (live && live !== 'ios' && !(e2eBuild && /^http:\/\/127\.0\.0\.1:\d+\//.test(live))) throw new Error('TENDHEARTH_LIVE_UPDATE must be "ios".')
  return {
    ...config,
    // 原生部分的代号:只有它一样的新界面才装得进来
    runtimeVersion: native.runtime,
    updates: live ? {
      url: live === 'ios' ? `https://dl.tendhearth.com/app/ios/${native.runtime}/manifest` : live,
      codeSigningCertificate: './certs/app-update.pem', codeSigningMetadata: { keyid: 'main', alg: 'rsa-v1_5-sha256' },
    } : { enabled: false },
    ios: { ...config.ios, appleTeamId: team },
    android: { ...config.android, intentFilters: androidIntentFilters(dev), ...(gs ? { googleServicesFile: gs } : {}) },
    plugins: [
      ...config.plugins,
      ['expo-notifications', { mode: apnsEnv, icon: './assets/images/notification-icon.png', color: '#4f6b4f' }],
      ['./plugins/with-ios-notify', { teamId: team }],
      './plugins/with-android-push',
      // iOS 27 要求 UIScene 生命周期(否则启动即崩);接上 expo 自带的场景委托
      './plugins/with-ios-scene',
      ['./plugins/with-app-links', { dev }],
      ['expo-share-intent', share.shareIntentParams(bundleId)],
      ...(e2eBuild ? [['./plugins/with-ios-uitests', { teamId: team }]] : []),
    ],
    extra: {
      ...(config.extra || {}),
      apnsEnv,
      ...(accountEnabled ? { accountEnabled: true, pushDeliveryGroup: share.appGroup(bundleId) } : {}),
      ...(accountOrigin ? { accountOrigin } : {}),
      // 真机验收构建(TENDHEARTH_UITESTS=1,Release 包 + 沙盒 APNs):像开发构建一样认自定义 scheme / staging 配对链接与 dev-e2e 页(src/e2e-build.ts)
      ...(e2eBuild ? { e2eBuild: true } : {}),
      keychainGroup: `${team}.${SHARED_GROUP}`,
      eas: {
        ...((config.extra && config.extra.eas) || {}),
        build: { experimental: { ios: { appExtensions: [{
          targetName: TARGET,
          bundleIdentifier: `${bundleId}.notify`,
          entitlements: extensionEntitlements(accountEnabled ? share.appGroup(bundleId) : undefined),
        }, share.easAppExtension(bundleId)] } } },
      },
    },
  }
}
