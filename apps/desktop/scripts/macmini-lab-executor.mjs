import { execFileSync } from 'node:child_process'
import { homedir } from 'node:os'
import { dirname } from 'node:path'
import { Readable } from 'node:stream'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { manageJob, runChild, startJob } from './macmini-lab-jobs.mjs'
import { assertLaneAllowed, isLongJob, miniConfiguration, opensWindow, validateRequest } from './macmini-ui-protocol.mjs'
import { runRemote } from './macmini-ui-remote.mjs'
import { receiveAppSnapshot } from './macmini-app-snapshot.mjs'
import { receiveBrowserSnapshot } from './macmini-browser-snapshot.mjs'
import { jobLifecycle } from './macmini-job-lifecycle.mjs'

function currentMini() {
  return miniConfiguration({ computerName: execFileSync('/usr/sbin/scutil', ['--get', 'ComputerName'], { encoding: 'utf8' }).trim(),
    homeDir: homedir(), platformName: process.platform })
}

export async function run(request, input, executorDir, timeoutMs) {
  if (request?.kind === 'job') return manageJob(executorDir, request)
  if (request?.kind === 'ui' && request.job?.id !== undefined) {
    const deadline = performance.now() + (timeoutMs ?? 14400000)
    const chunks = []
    let size = 0
    const timer = setTimeout(() => input.destroy(Error('UI lab job timed out')), Math.min(timeoutMs ?? 14400000, 2147483647))
    try {
      for await (const chunk of input) {
        const bytes = Buffer.from(chunk)
        size += bytes.length
        if (size > 1024) throw Error('UI lab request is too large')
        chunks.push(bytes)
      }
    } finally { clearTimeout(timer) }
    const body = Buffer.concat(chunks)
    const { command } = validateRequest(JSON.parse(body))
    if (!isLongJob(command)) return runRemote(Readable.from([body]), executorDir, jobLifecycle({ timeoutMs }))
    if (opensWindow(command)) {
      const mini = currentMini()
      try { assertLaneAllowed(mini, command) } catch (error) { console.error(error.message); return 2 }
    }
    return startJob(executorDir, request.job.id, body, deadline)
  }
  if (request?.kind === 'ui') return runRemote(input, executorDir, jobLifecycle({ timeoutMs }))
  const { kind, sha } = request ?? {}
  if (!['browser-snapshot', 'app-snapshot', 'app-verified-snapshot'].includes(kind) ||
    typeof sha !== 'string' || !/^[a-f0-9]{40}$/.test(sha)) throw Error('Invalid snapshot entry or source commit')

  const lifecycle = jobLifecycle({ timeoutMs })
  let mini
  try {
    mini = currentMini()
  } catch (error) {
    await lifecycle.finish()
    throw error
  }
  if (kind === 'browser-snapshot') await receiveBrowserSnapshot({ mini, sha, input, lifecycle, harnessRoot: executorDir })
  else if (kind === 'app-snapshot') await receiveAppSnapshot({ mini, sha, input, lifecycle })
  else await receiveBrowserSnapshot({ mini, sha, input, lifecycle, target: 'app', selectActiveRoot: (config, root) => ({ ...config, appRoot: root }) })
}

if (process.argv[2] === '--job' && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await runChild(dirname(fileURLToPath(import.meta.url)), process.argv[3], Number(process.argv[4]), runRemote)
}
