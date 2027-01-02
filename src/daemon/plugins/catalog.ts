/**
 * Plugin catalog (the "market") — a static JSON registry you curate, hosted in
 * a git repo (Obsidian community-plugins.json / Homebrew tap style). The index
 * only holds POINTERS: each entry names a git source; the plugin's actual files
 * live in its own repo, versioned by tags. `plugin search/install` and the
 * dashboard market read this.
 *
 * Installing lives in ./install.ts — the only way a catalog entry gets onto disk.
 */
import { readFileSync } from 'node:fs'
import { cmpVersion } from './registry'

export interface CatalogEntry {
  name: string
  version: string
  source: { type: 'git'; url: string; ref?: string; commit?: string }
  displayName?: string
  description?: string
  author?: string
  homepage?: string
  minWechatCcVersion?: string
}
export interface Catalog { plugins: CatalogEntry[] }

/** The default curated registry (override per-user with the env var below). */
export const DEFAULT_REGISTRY_URL =
  'https://raw.githubusercontent.com/tendhearth/wechat-cc-plugins/main/registry.json'

/**
 * Resolve the registry URL at call time (not module load) so WECHAT_CC_PLUGIN_REGISTRY
 * — an https URL or a local file path, handy for a private/test registry — is
 * honored without a restart.
 */
export function registryUrl(): string {
  return process.env.WECHAT_CC_PLUGIN_REGISTRY || DEFAULT_REGISTRY_URL
}

const NAME_RE = /^[a-zA-Z0-9][a-zA-Z0-9_-]*$/

function isObject(v: unknown): v is Record<string, unknown> {
  return !!v && typeof v === 'object' && !Array.isArray(v)
}

/**
 * Validate an untrusted registry document. Structural problems (not an object /
 * no `plugins` array) hard-fail. Individual bad entries are SKIPPED, not fatal —
 * one malformed entry must not take the whole market offline (Obsidian/npm do
 * the same). `skipped` lists why each was dropped.
 */
export function parseCatalog(raw: unknown): { ok: true; catalog: Catalog; skipped: string[] } | { ok: false; reason: string } {
  if (!isObject(raw) || !Array.isArray(raw.plugins)) {
    return { ok: false, reason: 'registry must be an object with a "plugins" array' }
  }
  const plugins: CatalogEntry[] = []
  const skipped: string[] = []
  raw.plugins.forEach((e, i) => {
    const label = isObject(e) && typeof e.name === 'string' ? e.name : `#${i}`
    const drop = (reason: string) => { skipped.push(`${label}: ${reason}`); return undefined }
    if (!isObject(e)) return drop('not an object')
    const { name, version, source } = e
    if (typeof name !== 'string' || !NAME_RE.test(name)) return drop(`bad name ${JSON.stringify(name)}`)
    if (typeof version !== 'string' || !version) return drop('version required')
    if (!isObject(source) || source.type !== 'git' || typeof source.url !== 'string') return drop('source must be { type:"git", url }')
    if (source.ref !== undefined && typeof source.ref !== 'string') return drop('source.ref must be a string')
    if (source.commit !== undefined && (typeof source.commit !== 'string' || !/^[0-9a-f]{40}$/.test(source.commit))) return drop('source.commit must be a full commit hash')
    plugins.push({
      name, version,
      source: { type: 'git', url: source.url, ...(source.ref ? { ref: source.ref } : {}), ...(source.commit ? { commit: source.commit } : {}) },
      ...(typeof e.displayName === 'string' ? { displayName: e.displayName } : {}),
      ...(typeof e.description === 'string' ? { description: e.description } : {}),
      ...(typeof e.author === 'string' ? { author: e.author } : {}),
      ...(typeof e.homepage === 'string' ? { homepage: e.homepage } : {}),
      ...(typeof e.minWechatCcVersion === 'string' ? { minWechatCcVersion: e.minWechatCcVersion } : {}),
    })
  })
  return { ok: true, catalog: { plugins }, skipped }
}

/** Fetch + parse the catalog. `url` may be an http(s) URL or a local file path. */
export async function fetchCatalog(url = registryUrl()): Promise<Catalog> {
  let text: string
  if (/^https?:\/\//.test(url)) {
    // 10s timeout so a hung/slow registry host can't wedge the CLI or a daemon request.
    const resp = await fetch(url, { signal: AbortSignal.timeout(10_000) })
    if (!resp.ok) throw new Error(`registry fetch failed: HTTP ${resp.status} ${url}`)
    text = await resp.text()
  } else {
    text = readFileSync(url.replace(/^file:\/\//, ''), 'utf8')
  }
  let json: unknown
  try { json = JSON.parse(text) } catch (e) { throw new Error(`registry is not valid JSON: ${e instanceof Error ? e.message : String(e)}`) }
  const parsed = parseCatalog(json)
  if (!parsed.ok) throw new Error(`registry invalid: ${parsed.reason}`)
  if (parsed.skipped.length) {
    // eslint-disable-next-line no-console
    console.warn(`[plugins] registry: skipped ${parsed.skipped.length} bad entr${parsed.skipped.length === 1 ? 'y' : 'ies'}: ${parsed.skipped.join('; ')}`)
  }
  return parsed.catalog
}

/** True when the catalog offers a strictly newer version than what's installed. */
export function updateAvailable(installedVersion: string | undefined, entry: CatalogEntry): boolean {
  if (!installedVersion) return false
  return cmpVersion(entry.version, installedVersion) === 1
}
