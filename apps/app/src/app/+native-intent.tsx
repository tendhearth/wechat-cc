import { ACCOUNT_ENABLED, ACCOUNT_TEST_BUILD } from '../account/native'
import { E2E_BUILD } from '../e2e-build'
import { computerFixtureName, fixturePushHref, installComputerFixture } from '../state/computer-fixture'
import { rewriteSystemPath } from '../push/open'

// 系统交来的深链(安卓点通知、别的 app 发的 tendhearth://…)进路由之前先洗一遍:见 push/open.ts rewriteSystemPath。
export function redirectSystemPath({ path }: { path: string; initial: boolean }): string | Promise<string> {
  try {
    const route = rewriteSystemPath(path, __DEV__, undefined, E2E_BUILD, ACCOUNT_ENABLED)
    if (!ACCOUNT_TEST_BUILD || !ACCOUNT_ENABLED) return route
    const match = /^(?:tendhearth:\/\/|\/)?dev-e2e\?([^#]+)$/.exec(route)
    if (!match) return route
    const params = new URLSearchParams(match[1])
    const op = params.get('op')
    const fixture = computerFixtureName(op) ?? computerFixtureName(params.get('fixture'))
    if (!fixture) return route
    return installComputerFixture(fixture).then(() => {
      if (op === 'computer-push-studio') return fixturePushHref('studio') ?? '/'
      if (op === 'computer-push-home') return fixturePushHref('home') ?? '/'
      return '/'
    }, () => '/')
  } catch { return '/' }
}
