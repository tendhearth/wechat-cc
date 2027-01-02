// 「插件」(2027-01-02)的纯视图模型:装着的一行说开没开,能装的一行说谁写的;正在装的那件说到哪了。纯 TS,不碰 react / expo。
import type { PluginsT } from '../backend/types'
import { t, type Lang, type MessageKey } from '../i18n'

const ENDED: Record<string, MessageKey> = { plugin_download: 'plugins.failedDownload', plugin_setup: 'plugins.failedSetup', plugin_not_ready: 'plugins.failedSetup', plugin_mismatch: 'plugins.failedMatch', plugin_bad_source: 'plugins.failedMatch' }
export const pluginBusy = (d: Pick<PluginsT, 'job'>) => d.job?.state === 'downloading' || d.job?.state === 'setting_up'

export function pluginJob(d: PluginsT, lang: Lang): string | null {
  const j = d.job
  if (!j) return null
  const name = [...d.installed, ...d.available].find(p => p.name === j.name)?.title ?? j.name
  return t(lang, j.state === 'downloading' ? 'plugins.downloading' : j.state === 'setting_up' ? 'plugins.settingUp' : j.state === 'done' ? 'plugins.done' : j.update ? 'plugins.failedUpdate' : ENDED[j.error ?? ''] ?? 'plugins.failed', { name })
}
export const installedLine = (p: PluginsT['installed'][number], lang: Lang) =>
  [t(lang, !p.on ? 'plugins.off' : p.ready ? 'plugins.on' : 'plugins.notReady'), p.version, p.update ? t(lang, 'plugins.update', { version: p.update.version }) : ''].filter(Boolean).join(' · ')
export const availableLine = (p: PluginsT['available'][number], lang: Lang) => [p.author ? t(lang, 'plugins.by', { author: p.author }) : '', p.version].filter(Boolean).join(' · ')

const NOTES: Record<string, MessageKey> = { plugin_moved: 'plugins.moved', not_found: 'plugins.moved', plugin_taken: 'plugins.taken', plugin_catalog: 'plugins.stale', busy: 'plugins.busy', uncertain: 'plugins.uncertain', timeout: 'plugins.uncertain' }
export const pluginNote = (code: string): MessageKey => NOTES[code] ?? 'plugins.notDone'
