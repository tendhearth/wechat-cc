/**
 * hub 主备接进 daemon 的那一份(只有模块表 daemon-modules.ts 引这个文件)。默认关:没配 `hub_ha` ⇒ off。
 * 接管钩子(停主机职责 / 恢复快照 / 接管 App 面 / 接管微信面)由拿得到那些东西的模块经 `HubHaRuntime.bindHooks` 晚绑定。
 */
import type { Foundation } from '../foundation'
import type { DaemonModule } from '../modules/container'
import { hubHaFeature, type HubHaRuntime } from './index'

export function hubHaModule(f: Foundation): DaemonModule<HubHaRuntime> {
  return hubHaFeature({ stateDir: f.stateDir })
}
