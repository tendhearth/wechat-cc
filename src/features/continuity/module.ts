/**
 * 主权延续同步接进 daemon 的那一份(模块清单在 index.ts)。只有 daemon-modules.ts import 这个文件。
 * 要的只有 stateDir;主备身份(setPublishingEnabled / Hub 纪元)在接 hub-failover 时由整合方填。
 */
import type { DaemonModule } from '../../daemon/modules/container'
import type { Foundation } from '../../daemon/foundation'
import { continuityFeature, type ContinuityService } from './index'

export function continuityModule(f: Foundation): DaemonModule<ContinuityService> {
  return continuityFeature({ stateDir: f.stateDir })
}
