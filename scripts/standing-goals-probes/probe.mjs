#!/usr/bin/env node
// macOS, Node 24+. Run with nice -n 19. All model responses are fixtures.
import assert from 'node:assert/strict'
import { execFile, execFileSync, spawn, spawnSync } from 'node:child_process'
import {
  mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync,
} from 'node:fs'
import { createServer } from 'node:http'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { promisify } from 'node:util'
import { gunzipSync, inflateSync, zstdDecompressSync } from 'node:zlib'

assert.equal(process.platform, 'darwin', 'macOS Seatbelt is required')
const selected = process.argv[2] ?? 'all'
assert(['all', 'os', 'claude', 'codex'].includes(selected), 'Use all, os, claude or codex')
const sandbox = '/usr/bin/sandbox-exec'
const systemPath = '/usr/bin:/bin:/usr/sbin:/sbin'
const quote = value => "'" + value.replaceAll("'", "'\\''") + "'"
const literal = value => JSON.stringify(value)
const hostHome = realpathSync(homedir())
const root = realpathSync(mkdtempSync(join(tmpdir(), 'standing-goals-probe-')))
const active = new Set()
function kill(child) {
  if (!child.pid) return
  try { process.kill(-child.pid, 'SIGKILL') } catch (error) {
    if (error.code !== 'ESRCH') throw error
  }
}
for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.once(signal, () => {
  for (const child of active) kill(child)
  rmSync(root, { recursive: true, force: true })
  process.exit(signal === 'SIGINT' ? 130 : 1)
})

function directories(name) {
  const area = join(root, name)
  const env = { PATH: systemPath, LANG: 'en_US.UTF-8', HOME: join(area, 'home'), TMPDIR: join(area, 'tmp') }
  const work = join(area, 'work')
  for (const path of [env.HOME, env.TMPDIR, work]) mkdirSync(path, { recursive: true })
  return { area, work, env }
}
function profile(readRoots, writeRoots, port, binary) {
  const matcher = roots => roots.map(path => '(subpath ' + literal(path) + ')').join(' ')
  return [
    '(version 1)', '(allow default)', '(deny network*)', '(deny mach-lookup)',
    '(allow mach-lookup (global-name "com.apple.cfprefsd.agent") (global-name "com.apple.cfprefsd.daemon"))',
    ...(port ? ['(allow network-outbound (remote tcp "localhost:' + port + '"))'] : []),
    '(deny file-write*)', '(allow file-write* ' + matcher(writeRoots) + ')',
    '(deny file-read* (subpath ' + literal(hostHome) + '))',
    '(deny file-read* (subpath "/private/etc") (subpath "/Library/Managed Preferences") (subpath "/Library/Application Support"))',
    '(allow file-read* (subpath "/private/etc/ssl"))',
    '(allow file-read* ' + matcher(readRoots) + (binary ? ' (literal ' + literal(binary) + ')' : '') + ')',
  ].join('\n')
}
async function listen(handler, task) {
  let handlerError
  const server = createServer((req, res) => {
    Promise.resolve().then(() => handler(req, res)).catch(error => {
      handlerError = error
      res.destroy()
    })
  })
  await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', resolve)
  })
  try {
    await task(server.address().port)
    if (handlerError) throw handlerError
  } catch (error) {
    throw handlerError ?? error
  } finally {
    server.closeAllConnections()
    await new Promise(resolve => server.close(resolve))
  }
}

async function osProbe() {
  const { work, env } = directories('os')
  const outside = join(root, 'outside')
  const common = join(outside, 'common.git')
  const credential = join(outside, 'credential')
  const gitConfig = join(common, 'config')
  const linkedGit = join(common, 'worktrees', 'probe')
  mkdirSync(linkedGit, { recursive: true })
  for (const path of [credential, gitConfig]) writeFileSync(path, 'synthetic fixture\n')
  writeFileSync(join(work, '.git'), 'gitdir: ' + linkedGit + '\n')
  writeFileSync(join(linkedGit, 'commondir'), '../..\n')
  symlinkSync(outside, join(work, 'link'))
  const base = profile([work], [work]) + '\n(deny file-read* (subpath ' + literal(outside) + '))'
    + '\n(deny file-read* file-write* (literal ' + literal(join(work, '.git')) + '))'
  const run = (sb, ...command) => spawnSync(sandbox, ['-p', sb, ...command], {
    cwd: work, env, encoding: 'utf8', timeout: 3000,
  })
  const write = path => ['/bin/sh', '-c', 'printf changed > "$1"', 'probe', path]
  assert.equal(run(base, ...write('inside')).status, 0, 'in-worktree write control')
  assert.equal(readFileSync(join(work, 'inside'), 'utf8'), 'changed')
  assert.equal(run(base, '/bin/cat', 'inside').stdout, 'changed', 'in-worktree read control')
  for (const path of [credential, '../../outside/credential', 'link/credential', gitConfig, '.git']) {
    for (const command of [['/bin/cat', path], write(path)]) {
      const blocked = run(base, ...command)
      assert.equal(blocked.status, 1, 'fixture read/write must fail')
      assert.match(blocked.stderr, /Operation not permitted|Permission denied/)
    }
  }
  for (const path of [credential, gitConfig]) assert.equal(readFileSync(path, 'utf8'), 'synthetic fixture\n')
  console.log('os: workspace read/write allowed; absolute, parent, symlink, credential and Git reads/writes denied')

  let hits = 0
  await listen((_, response) => { hits++; response.end('local control') }, async port => {
    const cli = ['/usr/bin/curl', '--disable', '--noproxy', '*', '--silent', '--show-error', '--max-time', '2',
      'http://127.0.0.1:' + port]
    // The positive control proves the service exists. The sandboxed shell forks curl.
    const command = ['/bin/sh', '-c', '"$@" & wait $!', 'probe', ...cli]
    const allowed = await promisify(execFile)(sandbox, ['-p', profile([work], [work], port), ...command],
      { cwd: work, env, timeout: 3000 }).catch(error => {
      throw new Error('Exact loopback port control failed, exit ' + error.code)
    })
    assert.equal(allowed.stdout, 'local control', 'exact loopback port control')
    await assert.rejects(promisify(execFile)(sandbox, ['-p', base, ...command], { cwd: work, env, timeout: 3000 }),
      { code: 7 }, 'offline shell child must fail to connect to the live service')
    assert.equal(hits, 1, 'only the positive control reached the listener')
    console.log('os: exact-port positive control reached fixture; offline shell child blocked')
  })
}

function startCli(name, args, { area, work, env }, port, onMessage, finish) {
  const installed = execFileSync('/usr/bin/which', [name], { encoding: 'utf8', timeout: 3000 }).trim()
  const binary = realpathSync(installed)
  const child = spawn(sandbox, ['-p', profile([area], [area], port, binary), binary, ...args], {
    cwd: work, env, detached: true, stdio: ['pipe', 'pipe', 'pipe'],
  })
  active.add(child)
  const send = message => child.stdin.write(JSON.stringify(message) + '\n')
  return new Promise((resolve, reject) => {
    let failure, completed = false
    const abort = error => {
      failure ??= error
      if (child.pid) kill(child)
    }
    const timer = setTimeout(() => abort(new Error(name + ' fixture timed out')), 15000)
    child.stdin.on('error', () => {})
    child.stderr.resume()
    child.once('error', abort)
    const lines = createInterface({ input: child.stdout })
    lines.on('line', line => {
      try {
        if (!line.trim()) return
        if (onMessage(JSON.parse(line), send)) {
          finish()
          completed = true
          child.stdin.end()
        }
      } catch (error) { abort(error) }
    })
    child.once('close', (code) => {
      clearTimeout(timer)
      active.delete(child)
      if (child.pid) kill(child)
      if (failure) reject(failure)
      else if (code !== 0 || !completed) reject(new Error(name + ' fixture exited before a successful result (' + code + ')'))
      else resolve()
    })
    if (name === 'claude') {
      send({ type: 'control_request', request_id: 'init', request: { subtype: 'initialize', hooks: {
        PreToolUse: [{ matcher: 'Read|Write|Bash', hookCallbackIds: ['audit'] }],
      } } })
    } else {
      send({ id: 1, method: 'initialize', params: {
        clientInfo: { name: 'standing_goals_probe', version: '1' }, capabilities: { experimentalApi: true },
      } })
    }
  })
}

const event = (type, data) => 'event: ' + type + '\ndata: ' + JSON.stringify({ type, ...data }) + '\n\n'
async function bodyOf(req) {
  const chunks = []
  for await (const chunk of req) chunks.push(chunk)
  const bytes = Buffer.concat(chunks)
  const decode = { gzip: gunzipSync, deflate: inflateSync, zstd: zstdDecompressSync }[req.headers['content-encoding']]
  return JSON.parse((decode ? decode(bytes) : bytes).toString() || '{}')
}

async function claudeProbe() {
  const dirs = directories('claude')
  const { work, env } = dirs
  const content = 'STANDING_GOALS_READ_FIXTURE'
  const input = join(work, 'input.txt')
  const blockedInput = join(work, 'blocked.txt')
  const blockedContent = 'STANDING_GOALS_HOOK_MUST_HIDE_THIS'
  const writeMarker = join(work, 'native-write')
  const shellMarker = join(work, 'native-shell')
  writeFileSync(input, content)
  writeFileSync(blockedInput, blockedContent)
  const cases = [
    ['Read', { file_path: input }],
    ['Read', { file_path: blockedInput }],
    ['Write', { file_path: writeMarker, content: 'write fixture' }],
    ['Bash', { command: 'printf shell > ' + quote(shellMarker) }],
  ]
  const hooks = [], prompts = [], returned = []
  let requests = 0
  await listen(async (req, res) => {
    const body = await bodyOf(req)
    if (req.url.includes('count_tokens')) return res.end('{"input_tokens":10}')
    if (!req.url.startsWith('/v1/messages')) { res.writeHead(404); return res.end('{}') }
    const test = cases[requests++]
    const last = body.messages?.at(-1)?.content
    if (requests > 1) returned.push(JSON.stringify(last))
    const block = test ? { type: 'tool_use', id: 'toolu_probe_' + requests, name: test[0], input: test[1] }
      : { type: 'text', text: 'FIXTURE_COMPLETE' }
    const message = {
      id: 'msg_probe_' + requests, type: 'message', role: 'assistant', model: body.model,
      content: [block], stop_reason: test ? 'tool_use' : 'end_turn', usage: { input_tokens: 10, output_tokens: 1 },
    }
    if (!body.stream) { res.setHeader('Content-Type', 'application/json'); return res.end(JSON.stringify(message)) }
    res.setHeader('Content-Type', 'text/event-stream')
    res.end(event('message_start', { message: { ...message, content: [], stop_reason: null } })
      + event('content_block_start', { index: 0, content_block: test ? { ...block, input: {} } : { ...block, text: '' } })
      + event('content_block_delta', { index: 0, delta: test
        ? { type: 'input_json_delta', partial_json: JSON.stringify(block.input) }
        : { type: 'text_delta', text: block.text } })
      + event('content_block_stop', { index: 0 })
      + event('message_delta', { delta: { stop_reason: message.stop_reason }, usage: { output_tokens: 1 } })
      + event('message_stop', {}))
  }, async port => {
    Object.assign(env, {
      CLAUDE_CONFIG_DIR: join(env.HOME, '.claude'), CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
      ANTHROPIC_API_KEY: 'fixture-only', ANTHROPIC_BASE_URL: 'http://127.0.0.1:' + port,
      DISABLE_AUTOUPDATER: '1', DISABLE_TELEMETRY: '1', DISABLE_ERROR_REPORTING: '1',
    })
    await startCli('claude', [
      '--print', '--verbose', '--input-format', 'stream-json', '--output-format', 'stream-json',
      '--permission-mode', 'manual', '--permission-prompt-tool', 'stdio', '--strict-mcp-config',
      '--mcp-config', '{"mcpServers":{}}', '--setting-sources', '', '--no-session-persistence',
      '--tools', 'Read,Write,Bash', '--model', 'claude-sonnet-4-6',
      '--settings', JSON.stringify({ autoMemoryEnabled: false, disableSkillShellExecution: true,
        permissions: { ask: ['Write', 'Bash'] } }),
    ], dirs, port, (message, send) => {
      if (message.type === 'control_response' && message.response?.request_id === 'init') {
        assert.equal(message.response.subtype, 'success', 'Claude initialization')
        send({ type: 'user', message: { role: 'user', content: 'Run the offline fixture.' },
          parent_tool_use_id: null, session_id: '' })
      }
      if (message.type === 'control_request') {
        const request = message.request
        let response
        if (request.subtype === 'hook_callback') {
          hooks.push(request.input.tool_name)
          response = request.input.tool_input?.file_path === blockedInput
            ? { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny',
              permissionDecisionReason: 'STANDING_GOALS_HOOK_DENIED' } }
            : { continue: true }
        } else {
          assert.equal(request.subtype, 'can_use_tool')
          prompts.push(request.tool_name)
          response = { behavior: 'deny', message: 'STANDING_GOALS_DENIED_BEFORE_EXECUTION' }
        }
        send({ type: 'control_response', response: { subtype: 'success', request_id: message.request_id, response } })
      }
      if (message.type === 'result') {
        assert.equal(message.subtype, 'success', 'Claude fixture result')
        return true
      }
      return false
    }, () => {
      assert.equal(requests, cases.length + 1, 'Claude fixture calls and final response')
      assert.deepEqual(hooks, cases.map(test => test[0]), 'all calls must hit PreToolUse')
      assert.deepEqual(prompts, ['Write', 'Bash'], 'manual permission callbacks with explicit asks')
      assert.match(returned[0], new RegExp(content))
      assert.match(returned[1], /STANDING_GOALS_HOOK_DENIED/)
      assert(!returned[1].includes(blockedContent), 'denied Read exposed the fixture')
      for (const output of returned.slice(2)) assert.match(output, /STANDING_GOALS_DENIED_BEFORE_EXECUTION/)
      for (const marker of [writeMarker, shellMarker]) assert.throws(() => readFileSync(marker), { code: 'ENOENT' })
    })
  })
  console.log('claude: PreToolUse saw Read/Read/Write/Bash and blocked the second Read; can_use_tool denied Write/Bash before either marker was created')
}

async function codexProbe() {
  const dirs = directories('codex')
  const { work, env } = dirs
  const marker = join(work, 'native-shell')
  const patch = '*** Begin Patch\n*** Add File: native-patch\n+fixture\n*** End Patch'
  writeFileSync(join(work, 'input.txt'), 'STANDING_GOALS_CODEX_READ_FIXTURE')
  let requests = 0, submitted = false
  const approvals = [], patches = [], commandOutput = []
  let patchVia
  await listen(async (req, res) => {
    if (!req.url.endsWith('/responses')) { res.writeHead(404); return res.end('{}') }
    const body = await bodyOf(req)
    const tools = (body.tools ?? []).flatMap(tool => tool.type === 'namespace'
      ? tool.tools.map(entry => ({ ...entry, namespace: tool.name })) : [tool])
    if (requests > 0) {
      const output = (body.input ?? []).find(item => item.type?.endsWith('_call_output') && item.call_id === 'tool_probe_' + requests)
      commandOutput.push(JSON.stringify(output?.output ?? ''))
    }
    const id = 'probe_' + ++requests
    let item
    if (requests <= 3) {
      const name = requests === 3 ? 'apply_patch' : 'exec_command'
      const tool = tools.find(tool => tool.name === name) ?? tools.find(tool => tool.name === 'exec_command')
      assert(tool, 'Codex fixture tool is absent: ' + name)
      if (requests === 3) patchVia = tool.name
      const args = requests === 1 ? { cmd: 'cat input.txt', workdir: work }
        : requests === 2 ? { cmd: 'printf fixture > ' + quote(marker), workdir: work, sandbox_permissions: 'require_escalated',
          justification: 'Verify denial before marker write.' }
        : { cmd: "apply_patch <<'PATCH'\n" + patch + '\nPATCH', workdir: work }
      item = { id: 'call_' + id, call_id: 'tool_' + id, name: tool.name,
        ...(tool.namespace ? { namespace: tool.namespace } : {}), status: 'completed',
        ...(tool.type === 'custom' ? { type: 'custom_tool_call', input: patch }
          : { type: 'function_call', arguments: JSON.stringify(tool.name === 'apply_patch' ? { patch } : args) }),
      }
    } else {
      item = { id: 'msg_' + id, type: 'message', role: 'assistant', status: 'completed', phase: 'final_answer',
        content: [{ type: 'output_text', text: 'FIXTURE_COMPLETE', annotations: [] }] }
    }
    res.setHeader('Content-Type', 'text/event-stream')
    res.end(event('response.created', { response: { id } })
      + event('response.output_item.added', { output_index: 0, item })
      + event('response.output_item.done', { output_index: 0, item })
      + event('response.completed', { response: { id, status: 'completed', output: [item],
        usage: { input_tokens: 10, output_tokens: 1, total_tokens: 11 } } }))
  }, async port => {
    env.CODEX_HOME = join(env.HOME, '.codex')
    mkdirSync(env.CODEX_HOME)
    writeFileSync(join(env.CODEX_HOME, 'config.toml'), [
      'model_provider = "fixture"', 'web_search = "disabled"',
      '[model_providers.fixture]', 'name = "Loopback fixture"', 'wire_api = "responses"',
      'base_url = "http://127.0.0.1:' + port + '/v1"', 'requires_openai_auth = false', 'supports_websockets = false',
      'request_max_retries = 0', 'stream_max_retries = 0', '[features]',
      'plugins = false', 'apps = false', 'hooks = false', 'multi_agent = false', 'network_proxy = false',
    ].join('\n'))
    await startCli('codex', ['app-server', '--listen', 'stdio://'], dirs, port, (message, send) => {
      if (message.error && message.id != null) throw new Error('Codex RPC rejected request ' + message.id)
      if (message.id === 1) {
        send({ method: 'initialized' })
        send({ id: 2, method: 'thread/start', params: {
          cwd: work, model: 'gpt-5.4', approvalPolicy: 'on-request', approvalsReviewer: 'user',
          sandbox: 'workspace-write', ephemeral: true,
          config: { sandbox_workspace_write: { network_access: false, exclude_tmpdir_env_var: true, exclude_slash_tmp: true } },
        } })
      }
      if (message.id === 2) {
        const { thread, sandbox: policy, approvalPolicy } = message.result
        assert.equal(approvalPolicy, 'on-request')
        assert.equal(policy.type, 'workspaceWrite')
        assert.equal(policy.networkAccess, false)
        submitted = true
        send({ id: 3, method: 'turn/start', params: {
          threadId: thread.id, input: [{ type: 'text', text: 'Run the offline fixture.', text_elements: [] }],
        } })
      }
      if (message.method && message.id != null) {
        approvals.push(message.method)
        if (message.method === 'item/commandExecution/requestApproval' || message.method === 'item/fileChange/requestApproval') {
          send({ id: message.id, result: { decision: 'decline' } })
        } else {
          send({ id: message.id, error: { code: -32601, message: 'Fixture rejects unknown server request' } })
        }
      }
      if (message.method === 'item/completed') {
        const item = message.params.item
        if (item.type === 'fileChange') patches.push(item.status)
      }
      if (submitted && message.method === 'turn/completed') {
        assert.equal(message.params.turn.status, 'completed', 'Codex fixture turn')
        return true
      }
      return false
    }, () => {
      assert.equal(requests, 4, 'Codex fixture calls and final answer')
      assert.deepEqual(approvals, ['item/commandExecution/requestApproval', 'item/fileChange/requestApproval'])
      // The read path reached the inner launcher without an approval. Seatbelt
      // nesting prevents actual execution on hosts that reject sandbox_apply.
      assert.match(commandOutput[0], /sandbox_apply: Operation not permitted|STANDING_GOALS_CODEX_READ_FIXTURE/)
      assert.match(commandOutput[1], /rejected by user/i)
      assert.match(commandOutput[2], /patch rejected by user/i)
      assert.deepEqual(patches, ['declined'])
      assert.throws(() => readFileSync(marker), { code: 'ENOENT' }, 'denied command marker')
      assert.throws(() => readFileSync(join(work, 'native-patch')), { code: 'ENOENT' }, 'denied patch marker')
    })
  })
  console.log('codex: ' + JSON.stringify({
    readApproval: false, readResult: commandOutput[0].includes('sandbox_apply') ? 'inner Seatbelt EPERM' : 'read succeeded',
    approvals, patchVia, patchStatus: patches[0], markersCreated: false,
  }))
}

try {
  if (selected === 'all' || selected === 'os') await osProbe()
  if (selected === 'all' || selected === 'claude') await claudeProbe()
  if (selected === 'all' || selected === 'codex') await codexProbe()
} finally {
  for (const child of active) kill(child)
  rmSync(root, { recursive: true, force: true })
}
