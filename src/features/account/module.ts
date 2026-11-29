import type { Foundation } from '../../daemon/foundation'
import { loadAgentConfig } from '../../lib/agent-config'
import { UNDER_TEST_RUNNER } from '../../lib/config'
import { accountFeature } from './index'

export function accountModule(f: Foundation) {
  const { account_enabled, account_origin } = loadAgentConfig(f.stateDir)
  return accountFeature({
    stateDir: f.stateDir,
    enabled: account_enabled,
    origin: account_origin,
    allowTestHttp: UNDER_TEST_RUNNER,
  })
}
