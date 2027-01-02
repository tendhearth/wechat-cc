/**
 * dev-shared-ui — 开发预览时自动监听手机共用画面(apps/app/src 与 packages/design-tokens/src),
 * 保存后自动重打 apps/desktop/src/generated/shared-ui.js;写盘自然触发 liveReload 刷新浏览器。
 */
import { existsSync, readFileSync, watch, writeFileSync, type FSWatcher } from 'node:fs'

export function shouldRebuildSharedUi(filename: string | null | undefined): boolean {
  if (!filename) return false
  const normalized = String(filename).replaceAll('\\', '/')
  if (/(^|\/)\..+\.sw[a-z]$|~$|(^|\/)\.DS_Store$/.test(normalized)) return false
  if (/\.test\.[cm]?[jt]sx?$/.test(normalized)) return false
  return true
}

export interface WatchSharedDesktopUiOpts {
  roots: string[]
  outPath: string
  build: () => Promise<string>
  log?: (line: string) => void
  debounceMs?: number
}

export interface SharedDesktopUiWatcher {
  trigger: () => Promise<void>
  close: () => void
}

export function watchSharedDesktopUi(opts: WatchSharedDesktopUiOpts): SharedDesktopUiWatcher {
  const log = opts.log ?? (() => {})
  const debounceMs = opts.debounceMs ?? 80
  const watchers: FSWatcher[] = []
  let timer: ReturnType<typeof setTimeout> | null = null
  let building = false
  let dirty = false
  let closed = false
  let inFlight: Promise<void> | null = null

  const runBuild = async (): Promise<void> => {
    if (closed) return
    if (building) {
      dirty = true
      return inFlight ?? Promise.resolve()
    }
    building = true
    const work = (async () => {
      try {
        do {
          dirty = false
          if (closed) break
          const t0 = Date.now()
          try {
            const next = await opts.build()
            if (closed) break
            let prev: string | null = null
            try { prev = readFileSync(opts.outPath, 'utf8') } catch { prev = null }
            if (prev !== next) {
              writeFileSync(opts.outPath, next)
              log(`shared-ui rebuilt (${(Buffer.byteLength(next) / 1024).toFixed(0)} KB, ${Date.now() - t0}ms)`)
            }
          } catch (err) {
            log(`shared-ui build failed: ${err instanceof Error ? err.message : String(err)}`)
          }
        } while (dirty && !closed)
      } finally {
        building = false
        inFlight = null
      }
    })()
    inFlight = work
    return work
  }

  const schedule = () => {
    if (closed) return
    if (timer) clearTimeout(timer)
    timer = setTimeout(() => {
      timer = null
      void runBuild()
    }, debounceMs)
  }

  for (const root of opts.roots) {
    if (!existsSync(root)) continue
    watchers.push(watch(root, { recursive: true }, (_event, filename) => {
      if (shouldRebuildSharedUi(filename)) schedule()
    }))
  }

  return {
    trigger: () => runBuild(),
    close() {
      closed = true
      if (timer) { clearTimeout(timer); timer = null }
      for (const w of watchers) w.close()
      watchers.length = 0
    },
  }
}
