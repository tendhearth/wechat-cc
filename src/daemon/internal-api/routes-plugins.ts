/**
 * internal-api plugin list — the desktop's read model (loadPlugins()). Installing, updating and switching
 * live in src/features/plugins/ (owner's phone / desktop only); changes apply when CC restarts itself once idle.
 */
import { type InternalApiDeps, type RouteTable } from './types'
import { loadPlugins, RETIRED_PLUGINS } from '../plugins/registry'
import { bundledPluginsDir, pluginDataDir } from '../plugins/paths'
import selfPkg from '../../../package.json' with { type: 'json' }

import { join } from 'node:path'
import { readJsonFile } from '../../lib/read-json-file'

function syncStatus(stateDir: string, name: string): Record<string, unknown> | null {
  try {
    const raw = readJsonFile(join(pluginDataDir(stateDir, name), 'sync-status.json')) as unknown
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
    const v = raw as Record<string, unknown>
    return {
      state: typeof v.state === 'string' ? v.state : 'unknown',
      running: v.running === true,
      last_success_at: typeof v.last_success_at === 'string' ? v.last_success_at : null,
      error: typeof v.error === 'string' ? v.error : null,
    }
  } catch { return null }
}

export function pluginRoutes(deps: InternalApiDeps): RouteTable {
  return {
    'GET /v1/plugins/list': () => {
      const loaded = loadPlugins({ stateDir: deps.stateDir, bundledDir: bundledPluginsDir(deps.stateDir), hostVersion: selfPkg.version })
      // Deliberately omit spec.env (could carry secrets a plugin declared) —
      // the dashboard only needs identity + state, not the spawn internals.
      // Hidden (infrastructure) plugins still load + run — just excluded
      // from this discovery surface. See hidden-plugins-design.md.
      return { status: 200, body: {
        host_version: selfPkg.version,
        plugins: loaded.filter(p => !p.manifest.hidden && !RETIRED_PLUGINS.has(p.name)).map(p => ({
          name: p.name,
          source: p.source,
          version: p.manifest.version ?? null,
          enabled: p.enabled,
          ready: p.ready,
          not_ready_reason: p.notReadyReason ?? null,
          display_name: p.manifest.displayName ?? p.name,
          description: p.manifest.description ?? null,
          tools: p.manifest.tools ?? [],
          command: p.spec.command,
          has_setup: !!p.manifest.setup,   // GUI shows a "run setup" button when true + not ready
          has_sync: !!p.manifest.sync,
          sync_status: p.manifest.sync ? syncStatus(deps.stateDir, p.name) : null,
        })),
      } }
    },
  }
}
