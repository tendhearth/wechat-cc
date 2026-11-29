import type { D1Migration } from 'cloudflare:test'
import type { AccountEnv } from '../src/env'

declare global {
  namespace Cloudflare {
    interface Env extends AccountEnv {
      MIGRATIONS: D1Migration[]
    }
  }
}
