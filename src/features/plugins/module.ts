/** 插件市场接进 daemon 的那一份(模块清单在 index.ts)。只有 daemon-modules.ts import 这个文件。 */
import type { Bootstrap } from '../../daemon/bootstrap'
import type { Foundation } from '../../daemon/foundation'
import type { DaemonModule } from '../../daemon/modules/container'
import { fetchCatalog } from '../../daemon/plugins/catalog'
import { installPlugin, pluginNote } from '../../daemon/plugins/install'
import { bundledPluginsDir } from '../../daemon/plugins/paths'
import { loadPlugins, setPluginEnabled } from '../../daemon/plugins/registry'
import { needsSetup, runPluginSetup } from '../../daemon/plugins/setup'
import { log } from '../../lib/log'
import selfPkg from '../../../package.json' with { type: 'json' }
import { pluginsFeature } from './index'

export function pluginsModule({ stateDir }: Foundation): DaemonModule<void> {
  const say = (line: string) => log('PLUGINS', line)
  return pluginsFeature({
    needs: ['bootstrap'],
    deps(ctx, signal) {
      const boot = ctx.get<Bootstrap>('bootstrap')
      return {
        load: () => loadPlugins({ stateDir, bundledDir: bundledPluginsDir(stateDir), hostVersion: selfPkg.version }),
        catalog: async () => (await fetchCatalog()).plugins,
        install: (e, after) => installPlugin(e, stateDir, { signal, log: say, ...(after ? { after } : {}) }),
        origin: p => pluginNote(p.dir)?.url ?? null,
        needsSetup,
        setup: p => runPluginSetup(p, stateDir, { signal, log: say }),
        enable: (name, on) => setPluginEnabled(stateDir, name, on),
        waiting: () => boot.pluginsChanged?.() ?? false,
        holdBusy: l => boot.holdBusy(l),
        log: say,
      }
    },
  })
}
