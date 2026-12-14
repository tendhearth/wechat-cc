// This entry never controls the current desktop. All execution goes over SSH.
import { randomUUID } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import { pathToFileURL } from 'node:url'
import { executorInvocation, installInvocation, jobInvocation, sshEnvironment, watchJob } from './macmini-lab-client.mjs'
import { defaultTarget, isLongJob } from './macmini-ui-protocol.mjs'

export function main(argv = process.argv, sourceEnv = process.env, ssh = spawnSync) {
  if (['affected', 'full', 'full-platform'].includes(argv[2])) throw Error('bun run verify runs on the primary Mac, never on mini')
  const command = argv[2] ?? 'status'
  const install = command === 'lab-install'
  const management = ['jobs', 'attach', 'cancel'].includes(command)
  const hasArgument = ['app-maestro', 'attach', 'cancel'].includes(command)
  const target = argv[hasArgument ? 4 : 3] ?? defaultTarget(install || management ? 'status' : command)
  const flow = command === 'app-maestro' ? (argv[3] ?? 'all') : undefined
  let job
  if (command === 'jobs') job = { kind: 'job', action: 'list' }
  else if (management) job = { kind: 'job', action: command, id: argv[3], ...(command === 'attach' && { outOffset: 0, errOffset: 0 }) }
  else if (isLongJob(command)) job = { kind: 'ui', command, flow, job: { id: randomUUID() } }

  // A function injected as the third argument still receives one synchronous wire request.
  const options = typeof ssh === 'object' ? ssh : undefined
  const sync = options?.spawnSync ?? (options ? spawnSync : ssh)
  if (job && (options || ssh === spawnSync)) return watchJob(job, target, sourceEnv, options)
  const request = job ? jobInvocation(job, target, sourceEnv) : install
    ? installInvocation(target, sourceEnv)
    : executorInvocation(command, target, flow, sourceEnv)
  if (install) console.log(`Installing macmini-lab-bootstrap.mjs v${request.version} sha256=${request.sha256} on ${target}`)
  const input = install ? request.input : Buffer.concat([request.header, Buffer.from(request.input)])
  const result = sync(request.file, request.args, { env: sshEnvironment(sourceEnv), input, stdio: ['pipe', 'inherit', 'inherit'] })
  if (result.error) console.error('Remote UI lab request failed:', result.error.message)
  return result.status ?? 1
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) process.exitCode = await main()
