import type { Foundation } from '../../daemon/foundation'
import { loadAgentConfig } from '../../lib/agent-config'
import { UNDER_TEST_RUNNER } from '../../lib/config'
import { accountFeature } from './index'

export function accountModule(f: Foundation) {
  return accountFeature({
    stateDir: f.stateDir,
    origin: loadAgentConfig(f.stateDir).account_origin,
    allowTestHttp: UNDER_TEST_RUNNER,
  })
}
