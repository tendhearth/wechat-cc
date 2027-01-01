// 从 cli.ts 逐字搬出(2026-09-27 cli 拆分,spec 2026-09-27-cli-split-design);行为、参数、文案不变。
import { defineCommand } from 'citty'
import { DEFAULT_STATE_DIR, STATE_DIR } from '../../lib/config'
import { restartDaemonAndWait } from '../daemon-restart'
import type { MacosQuietDeps } from '../../lib/macos-quiet'
const handAddCmd = defineCommand({
  meta: { name: 'add', description: 'Register a hand the brain can delegate tasks to (run on the BRAIN)' },
  args: {
    id: { type: 'positional', required: true, description: 'Hand id — lowercase slug, e.g. home', valueHint: 'id' },
    url: { type: 'positional', required: true, description: "Hand's A2A url (tailnet), e.g. http://home.ts.net:7000/a2a", valueHint: 'url' },
    name: { type: 'string', description: 'Display name (e.g. 家里) — used in 「让<name>执行 X」' },
    token: { type: 'string', required: true, description: 'Shared pairing token (≥16 chars; the SAME on the hand)' },
    json: { type: 'boolean', description: 'JSON envelope' },
  },
  async run({ args }) {
    const { addHand } = await import('../hand-pairing.ts')
    try {
      addHand(STATE_DIR, { id: args.id, url: args.url, ...(args.name ? { name: args.name } : {}), token: args.token })
      const label = args.name || args.id
      if (args.json) { console.log(JSON.stringify({ ok: true, id: args.id })); return }
      console.log(`已注册手「${label}」(${args.id}) → ${args.url}`)
      console.log(`在「${label}」那台机器上跑: wechat-cc hand accept --token <同一个token>`)
      console.log(`然后微信里说: 让${label}执行 <任务>`)
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      if (args.json) { console.log(JSON.stringify({ ok: false, error: msg })); return }
      console.error(`hand add failed: ${msg}`); process.exit(1)
    }
  },
})

const handAcceptCmd = defineCommand({
  meta: { name: 'accept', description: 'Accept a brain that may delegate tasks to THIS machine (run on the HAND)' },
  args: {
    token: { type: 'string', required: true, description: 'The shared pairing token (same as on the brain)' },
    'brain-id': { type: 'string', default: 'wechat-cc', description: "Brain's a2a self-id (default wechat-cc; must match its WECHAT_A2A_SELF_ID)" },
    'brain-url': { type: 'string', description: "Optional: brain's A2A url (only for the hand to call back later)" },
    json: { type: 'boolean', description: 'JSON envelope' },
  },
  async run({ args }) {
    const { acceptBrain } = await import('../hand-pairing.ts')
    try {
      acceptBrain(STATE_DIR, { brainId: args['brain-id'], token: args.token, ...(args['brain-url'] ? { brainUrl: args['brain-url'] } : {}) })
      if (args.json) { console.log(JSON.stringify({ ok: true, brainId: args['brain-id'] })); return }
      console.log(`已接受大脑「${args['brain-id']}」—— 这台现在可被它派活。`)
      console.log('还要:① 开 A2A 监听并绑到你的 Tailscale IP(别用 0.0.0.0):')
      console.log('     wechat-cc daemon a2a enable --host <本机 100.x.y.z> --port 8717,然后重启 daemon')
      console.log('   ② 把 http://<本机 100.x.y.z>:8717/a2a 填给大脑的 `hand add <url>`。')
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      if (args.json) { console.log(JSON.stringify({ ok: false, error: msg })); return }
      console.error(`hand accept failed: ${msg}`); process.exit(1)
    }
  },
})

const handInviteCmd = defineCommand({
  meta: { name: 'invite', description: '一条命令把这台配成「手」:自动开 A2A 监听 + 重启 + 出配对码(在 HAND 那台跑)' },
  args: {
    host: { type: 'string', description: '强制绑定到这个地址(默认自动挑:Tailscale 优先,其次局域网网卡)' },
    port: { type: 'string', description: 'A2A 端口(默认 8717)' },
    url: { type: 'string', description: "完全覆盖这台手的 A2A url(不碰配置、不重启)" },
    cancel: { type: 'boolean', description: 'Cancel any pending invite instead of minting one' },
    json: { type: 'boolean', description: 'JSON envelope' },
  },
  async run({ args }) {
    const { mintInvite, clearInvite, INVITE_TTL_MS } = await import('../../lib/a2a-pairing.ts')
    if (args.cancel) {
      clearInvite(STATE_DIR)
      if (args.json) { console.log(JSON.stringify({ ok: true, cancelled: true })); return }
      console.log('已取消待配对邀请。'); return
    }
    try {
      const { hostname } = await import('node:os')
      const { readA2AInfo, cmdDaemonA2AEnable } = await import('../agent.ts')
      const { planHandInvite } = await import('../hand-pairing.ts')
      const { pickAdvertisableHost } = await import('../../lib/local-address.ts')

      let handUrl = args.url
      if (!handUrl) {
        const port = args.port ? Number.parseInt(args.port, 10) : undefined
        if (port !== undefined && !Number.isFinite(port)) throw new Error(`port 得是数字,给的是 ${JSON.stringify(args.port)}`)
        const plan = planHandInvite({
          info: readA2AInfo(STATE_DIR),
          pick: pickAdvertisableHost(),
          ...(args.host ? { host: args.host } : {}),
          ...(port !== undefined ? { port } : {}),
        })
        if (plan.action === 'no_address') {
          throw new Error('找不到能让对端连上的本机地址(只有回环网卡)。装个 Tailscale,或用 --host 指定。')
        }
        if (plan.action === 'ready') {
          handUrl = plan.handUrl
        } else {
          // 挑地址这件事**一定要说出来** —— 多网卡时可能挑错,默默替用户决定
          // 还不告诉他,正是这个仓库反复栽的那种坑。
          const label = plan.why === 'tailscale' ? 'Tailscale 地址' : plan.why === 'lan' ? '局域网地址' : '你指定的地址'
          if (!args.json) console.log(`· 把 A2A 监听开到 ${label} ${plan.host}:${plan.port}(要换用 --host)`)
          cmdDaemonA2AEnable(STATE_DIR, { host: plan.host, port: plan.port })
          if (!args.json) console.log('· 重启 daemon 让它生效…')
          await restartDaemonAndWait(STATE_DIR, `http://${plan.host}:${plan.port}`)
          handUrl = `http://${plan.host}:${plan.port}/a2a`
        }
      }

      // 机器名随码带给大脑 —— 那边就不用再想一个 id/名字了。
      const handName = hostname()
      const { code, expiresMs } = mintInvite(STATE_DIR, { handUrl, nowMs: Date.now(), handName })
      if (args.json) { console.log(JSON.stringify({ ok: true, code, handUrl, handName, expiresMs })); return }
      const mins = Math.round(INVITE_TTL_MS / 60_000)
      console.log(`\n✅ 这台已经可以当「手」了 —— ${handUrl}`)
      console.log(`\n配对码(${mins} 分钟内有效,只能用一次):\n`)
      console.log(`  ${code}\n`)
      console.log('在大脑那台(绑了微信的那台)跑:')
      console.log(`  wechat-cc hand join ${code}`)
      console.log(`\n之后在微信里说「让${handName} 看看…」就派活给这台。`)
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      if (args.json) { console.log(JSON.stringify({ ok: false, error: msg })); return }
      console.error(`hand invite failed: ${msg}`); process.exit(1)
    }
  },
})


const handJoinCmd = defineCommand({
  meta: { name: 'join', description: 'Join a hand using its pairing code — auto-registers both sides (run on the BRAIN)' },
  args: {
    code: { type: 'positional', required: true, description: 'The pairing code from `hand invite`', valueHint: 'code' },
    id: { type: 'string', description: 'Hand id(小写 slug)。默认从码里带来的机器名推 —— 通常不用填' },
    name: { type: 'string', description: '显示名(如 家里)。默认用手那台的机器名 —— 微信里说「让<名字>…」就派给它' },
    json: { type: 'boolean', description: 'JSON envelope' },
  },
  async run({ args }) {
    const { joinHand } = await import('../hand-pairing.ts')
    const selfId = process.env.WECHAT_A2A_SELF_ID || 'wechat-cc'
    try {
      const r = await joinHand(STATE_DIR, { code: args.code, selfId, ...(args.id ? { id: args.id } : {}), ...(args.name ? { name: args.name } : {}) })
      if (args.json) { console.log(JSON.stringify(r)); return }
      if (!r.ok) { console.error(`配对失败: ${r.error}`); process.exit(1) }
      // --id/--name 现在都可省 —— 名字随邀请码从手那台带过来了。
      const label = args.name || r.id
      console.log(`✅ 已配对手「${label}」(${r.id}) → ${r.url}`)
      console.log(`微信里说:让${label} <任何话> —— 例如「让${label}看看日志」`)
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      if (args.json) { console.log(JSON.stringify({ ok: false, error: msg })); return }
      console.error(`hand join failed: ${msg}`); process.exit(1)
    }
  },
})

const handRelayInviteCmd = defineCommand({
  meta: { name: 'relay-invite', description: '零 VPN:给一只手出 wcc-hand:// 邀请链接(经 E2E 中继,不开端口;在 BRAIN 跑)' },
  args: {
    id: { type: 'positional', required: true, description: 'Hand id — lowercase slug, e.g. home', valueHint: 'id' },
    name: { type: 'string', description: '显示名(如 家里)—— 微信里说「让<名字>…」就派给它' },
    relay: { type: 'string', description: '中继地址(默认 agent-config 的 relay_v2_url,再缺省 wss://relay.tendhearth.com)' },
    direct: { type: 'string', description: '可选:手先试的直连 ws 地址(连不上再走中继)' },
    json: { type: 'boolean', description: 'JSON envelope' },
  },
  async run({ args }) {
    const { mintRelayHandInvite } = await import('../hand-pairing.ts')
    const { loadAgentConfig } = await import('../../lib/agent-config.ts')
    try {
      // 手的流经大脑的中继隧道进来;mintRelayHandInvite 会顺手打开 remote_tunnel —— 原来是关的就说一声。
      const tunnelWasOn = loadAgentConfig(STATE_DIR).remote_tunnel === true
      const r = mintRelayHandInvite(STATE_DIR, {
        id: args.id,
        ...(args.name ? { name: args.name } : {}),
        ...(args.relay ? { relayUrl: args.relay } : {}),
        ...(args.direct ? { directUrl: args.direct } : {}),
      })
      const tunnelOn = loadAgentConfig(STATE_DIR).remote_tunnel === true
      if (args.json) { console.log(JSON.stringify({ ok: true, ...r, tunnelEnabled: tunnelOn })); return }
      console.log(`✅ 已为手「${r.name}」(${r.handId}) 出邀请 —— 中继 ${r.relayUrl},大脑 ${r.hubId}`)
      console.log('\n邀请链接(带着密钥,只经可信渠道发给手那台):\n')
      console.log(`  ${r.uri}\n`)
      console.log('在手那台跑:')
      console.log(`  wechat-cc hand relay-join '${r.uri}'`)
      if (!tunnelWasOn && tunnelOn) console.log('· 已顺手打开中继隧道(agent-config 的 remote_tunnel: true)—— 手的流经它进来。')
      console.log('\n这台要重启 daemon 才开中继 hub:wechat-cc service stop && wechat-cc service start')
      console.log(`之后微信里说:让${r.name} <任务>`)
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      if (args.json) { console.log(JSON.stringify({ ok: false, error: msg })); return }
      console.error(`hand relay-invite failed: ${msg}`); process.exit(1)
    }
  },
})

/** 两个参数都是测试接缝:`quietDeps` 是假的 `defaults` 执行器 / 平台,`guardFrom` 是这台原来的状态目录;生产不传。 */
export function createHandRelayJoinCmd(quietDeps?: MacosQuietDeps, guardFrom: string = DEFAULT_STATE_DIR) {
  return defineCommand({
    meta: { name: 'relay-join', description: '零 VPN:用 wcc-hand:// 邀请链接把这台接到大脑(经中继出站连接;在 HAND 跑)' },
    args: {
      uri: { type: 'positional', required: true, description: 'The wcc-hand://v1#… link from `hand relay-invite`', valueHint: 'uri' },
      capabilities: { type: 'string', description: '逗号分隔的能力,如 exec,gpu(缺省 exec)' },
      seat: { type: 'string', description: '席位 seatId:provider[:egressTag],可重复或逗号分隔' },
      quiet: { type: 'boolean', description: '静音后台手:后台 QoS + 非交互委派环境;macOS 上顺手关掉崩溃对话框(见 hand quiet-macos)' },
      json: { type: 'boolean', description: 'JSON envelope' },
    },
    async run({ args, rawArgs }) {
      const { acceptRelayHandInvite, collectFlagValues, parseCapabilityList, parseSeatSpecs } = await import('../hand-pairing.ts')
      try {
        // --seat 可重复:citty 只留最后一个,所以从原始 argv 收齐。
        const seatValues = collectFlagValues(rawArgs, 'seat')
        if (seatValues.length === 0 && args.seat) seatValues.push(args.seat)
        const capabilities = parseCapabilityList(args.capabilities)
        const seats = parseSeatSpecs(seatValues)
        const r = acceptRelayHandInvite(STATE_DIR, {
          uri: args.uri,
          ...(capabilities.length ? { capabilities } : {}),
          ...(seats.length ? { seats } : {}),
          ...(args.quiet ? { quiet: true } : {}),
        })
        // --quiet:配置里的 yi_brain.quiet 已经写好;macOS 上再把崩溃对话框关掉(别的平台 apply 本身就是 no-op)。
        // 失败不让配对失败 —— 配对已经成了,只是少一层保护,说清楚怎么补。
        const quietMacos = args.quiet ? (await import('../../lib/macos-quiet.ts')).applyMacosQuietDefaults(quietDeps) : undefined
        const { carryGuardConfig, loadGuardConfig } = await import('../../daemon/guard/store')
        const guardCarried = carryGuardConfig(STATE_DIR, guardFrom)
        const guardOn = loadGuardConfig(STATE_DIR).enabled
        if (args.json) { console.log(JSON.stringify({ ok: true, ...r, guard: { enabled: guardOn, carried: guardCarried }, ...(quietMacos ? { quiet: true, quietMacos } : {}) })); return }
        console.log(`✅ 这台已作为手「${r.handId}」接到大脑 ${r.hubId}(中继 ${r.relayUrl}${r.directUrl ? `,先试直连 ${r.directUrl}` : ''})`)
        if (quietMacos) {
          console.log('· 静音后台手已开(yi_brain.quiet: true):daemon 后台 QoS,委派子进程不弹凭据窗口')
          if (!quietMacos.state.supported) console.log('· 这台不是 macOS —— 崩溃对话框 / taskpolicy 不适用,非交互环境照样生效')
          else if (quietMacos.ok) console.log('· 已关掉 macOS 崩溃对话框(CrashReporter DialogType=none)')
          else console.log(`· ⚠ 没能关掉 macOS 崩溃对话框:${quietMacos.error ?? '未知错误'} —— 稍后再跑 wechat-cc hand quiet-macos --apply`)
        }
        console.log(guardOn
          ? `· 网络守护开着${guardCarried ? '(沿用这台原来的设置)' : ''}`
          : '· 网络守护没开。这台要走 VPN 才能用 Claude 等服务的话,在同一个目录跑 wechat-cc guard enable')
        console.log('重启 daemon 生效:wechat-cc service stop && wechat-cc service start')
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err)
        if (args.json) { console.log(JSON.stringify({ ok: false, error: msg })); return }
        console.error(`hand relay-join failed: ${msg}`); process.exit(1)
      }
    },
  })
}

const handRevokeCmd = defineCommand({
  meta: { name: 'revoke', description: 'Revoke a hand (relay credential + A2A record) — its token stops working (run on the BRAIN)' },
  args: {
    id: { type: 'positional', required: true, description: 'Hand id to revoke', valueHint: 'id' },
    json: { type: 'boolean', description: 'JSON envelope' },
  },
  async run({ args }) {
    const { revokeHand } = await import('../hand-pairing.ts')
    try {
      const r = revokeHand(STATE_DIR, args.id)
      const found = r.removedFromRelay || r.removedFromA2A
      if (args.json) { console.log(JSON.stringify({ ok: found, id: args.id, ...r, ...(found ? {} : { error: 'unknown_hand' }) })); if (!found) process.exitCode = 1; return }
      if (!found) { console.error(`没有叫「${args.id}」的手。`); process.exitCode = 1; return }
      const where = [r.removedFromRelay ? '中继凭据' : '', r.removedFromA2A ? 'A2A 记录' : ''].filter(Boolean).join(' + ')
      console.log(`✅ 已撤销手「${args.id}」(${where})`)
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      if (args.json) { console.log(JSON.stringify({ ok: false, error: msg })); return }
      console.error(`hand revoke failed: ${msg}`); process.exit(1)
    }
  },
})

const handMineCmd = defineCommand({
  meta: { name: 'mine', description: '把一只手设成「我的电脑」:那台终端里说过的话会跟到家里、进记忆(在家里那台跑)' },
  args: {
    id: { type: 'positional', required: true, description: 'Hand id', valueHint: 'id' },
    off: { type: 'boolean', description: '撤回:不再收那台的会话(已经记下的留着)' },
    json: { type: 'boolean', description: 'JSON envelope' },
  },
  async run({ args }) {
    const { setOwnComputer } = await import('../hand-pairing.ts')
    const { openWechatDb } = await import('../../lib/db')
    const { makeOwnComputers } = await import('../../adapters/store/own-computers')
    const db = openWechatDb(STATE_DIR)
    try {
      const r = setOwnComputer(STATE_DIR, makeOwnComputers(db), args.id, !args.off)
      if (args.json) { console.log(JSON.stringify({ ok: true, id: args.id, mine: !args.off, ...r })); return }
      if (args.off) { console.log(r.changed ? `✅ 「${r.name}」不再是你的电脑:之后的会话不收,已经记下的留着\n· 以后重新打开,会把中间说过的补上。哪个项目不想补,先在那台跑 wechat-cc hand keep-local` : `「${r.name}」本来就不是`); return }
      console.log(`✅ 「${r.name}」是你的电脑了:那台终端里说过的话会跟到这里,几分钟内开始,那台记着的旧会话也一起来`)
      console.log('· 送的是双方说的话、步骤类型和文件名;命令、代码改动、输出不送。密钥会先过滤,但可能有漏')
      console.log('· 哪个项目不想送:在那台电脑的项目文件夹里跑 wechat-cc hand keep-local')
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      if (args.json) { console.log(JSON.stringify({ ok: false, error: msg })); process.exitCode = 1; return }
      console.error(`hand mine failed: ${msg}`); process.exitCode = 1
    } finally { db.close() }
  },
})

const handKeepLocalCmd = defineCommand({
  meta: { name: 'keep-local', description: '把一个项目设成「只留在这台」:它的会话、通知、权限请求都不送回家(在干活的那台跑)' },
  args: {
    path: { type: 'positional', required: false, description: '项目文件夹,不写就是当前文件夹', valueHint: 'path' },
    off: { type: 'boolean', description: '取消' },
    list: { type: 'boolean', description: '看看有哪些' },
    json: { type: 'boolean', description: 'JSON envelope' },
  },
  async run({ args }) {
    const { resolve } = await import('node:path')
    const { existsSync } = await import('node:fs')
    const { openWechatDb } = await import('../../lib/db')
    const { makeKeptLocal } = await import('../../adapters/store/kept-local')
    const { folderFacts, keepFolder } = await import('../../features/terminal/index')
    const { plistStateDir, readServicePlist } = await import('../service-state')
    // 要写进后台正在用的那份库(hook 也这样认):写错了地方会说「已生效」却照样送出去
    const db = openWechatDb(process.env.WECHAT_STATE_DIR || plistStateDir(readServicePlist()) || STATE_DIR)
    try {
      const kept = makeKeptLocal(db)
      if (!args.list) {
        const path = resolve(args.path ?? process.cwd())
        if (args.off) {
          const { released, still } = kept.release(await folderFacts(path))
          if (still.length) throw new Error(`${path} 还在只留在这台的文件夹里:${still.join('、')}。要放开就对那一个跑 --off`)
          if (!args.json) console.log(released.length ? `✅ 从现在起,在 ${released.join('、')} 说的话照常送回家;关着期间说的、正在做的这一轮都不补送` : `${path} 本来就没设`)
        } else {
          if (!existsSync(path)) throw new Error(`没有这个文件夹:${path}`)
          const { key } = await keepFolder(kept, path)
          if (!args.json) console.log(`✅ ${path} 只留在这台,马上生效${key ? '(整个仓库和它的其他工作副本都算)' : ''}\n· 停下的提醒和批准请求也不送,离开座位后不能在微信里批\n· 之前已经送回家的不会撤回`)
        }
      }
      const rows = kept.list()
      if (args.json) console.log(JSON.stringify({ ok: true, kept: rows }))
      else if (args.list) console.log(rows.length ? rows.join('\n') : '没有。')
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      if (args.json) { console.log(JSON.stringify({ ok: false, error: msg })); process.exitCode = 1; return }
      console.error(`hand keep-local failed: ${msg}`); process.exitCode = 1
    } finally { db.close() }
  },
})

const handListCmd = defineCommand({
  meta: { name: 'list', description: 'Show paired hands (you can delegate to) and brains (can delegate here)' },
  args: { json: { type: 'boolean', description: 'JSON envelope' } },
  async run({ args }) {
    const { listPairings } = await import('../hand-pairing.ts')
    const p = listPairings(STATE_DIR)
    if (args.json) { console.log(JSON.stringify(p)); return }
    console.log('可派活的手 (hands you can delegate to):')
    if (p.hands.length === 0 && p.relayHands.length === 0) console.log('  (无 —— 在手那台跑 wechat-cc hand invite,再在这台 hand join;或零 VPN:这台 hand relay-invite <id>)')
    for (const h of p.hands) console.log(`  ${h.name}  (${h.id})  →  ${h.url}${h.paused ? '  (paused)' : ''}`)
    for (const h of p.relayHands) console.log(`  ${h.name}  (${h.id})  →  经中继 (relay)`)
    console.log('\n可向这台派活的大脑 (brains that can delegate here):')
    if (p.brains.length === 0) console.log('  (无)')
    for (const b of p.brains) console.log(`  ${b.name}  (${b.id})`)
    if (p.relayBrain) {
      const b = p.relayBrain
      const via = [b.directUrl ? `直连 ${b.directUrl}` : '', b.hubDaemonId ? `中继 ${b.relayUrl ?? '?'} → ${b.hubDaemonId}` : ''].filter(Boolean).join(',再 ')
      console.log(`\n这台作为手「${b.handId}」连向的大脑 (relay brain):\n  ${via || '—'}`)
    }
    if (p.others.length > 0) {
      console.log('\n其他 A2A agents:')
      for (const o of p.others) console.log(`  ${o.name}  (${o.id})  [${o.capabilities.join(', ') || '—'}]`)
    }
  },
})

const handPingCmd = defineCommand({
  meta: { name: 'ping', description: "Check whether paired hands are reachable (fetches each hand's Agent Card)" },
  args: {
    target: { type: 'positional', required: false, description: 'A specific hand id or name (default: all)', valueHint: 'id|name' },
    json: { type: 'boolean', description: 'JSON envelope' },
  },
  async run({ args }) {
    const { pingHands } = await import('../hand-pairing.ts')
    const results = await pingHands(STATE_DIR, args.target ? { filter: args.target } : {})
    if (args.json) { console.log(JSON.stringify(results)); return }
    if (results.length === 0) {
      console.log(args.target ? `没有叫「${args.target}」的手。` : '没有可派活的手(先 hand invite / hand join)。')
      return
    }
    for (const r of results) console.log(`${r.ok ? '✅' : '❌'} ${r.name}  (${r.id})  ${r.detail}`)
    if (results.some(r => !r.ok)) process.exitCode = 1
  },
})

/** 同上:`quietDeps` 只给测试用。 */
export function createHandQuietMacosCmd(quietDeps?: MacosQuietDeps) {
  return defineCommand({
    meta: { name: 'quiet-macos', description: '静音后台手(macOS):不弹崩溃对话框 / 凭据窗口、不抢前台 CPU。默认只查看;--apply 才改' },
    args: {
      apply: { type: 'boolean', description: '关掉崩溃对话框(defaults write com.apple.CrashReporter DialogType none),并给 yi_brain 打开 quiet' },
      json: { type: 'boolean', description: 'JSON envelope' },
    },
    async run({ args }) {
      const { applyMacosQuietDefaults, inspectMacosQuietState, MACOS_QUIET_PROTECTIONS } = await import('../../lib/macos-quiet.ts')
      const { loadAgentConfig, saveAgentConfig } = await import('../../lib/agent-config.ts')
      try {
        let applied: ReturnType<typeof applyMacosQuietDefaults> | undefined
        let handQuietUpdated = false
        if (args.apply) {
          applied = applyMacosQuietDefaults(quietDeps)
          // quiet 本身(后台 QoS + 非交互环境)跟崩溃对话框是两回事:对话框没关掉也照样打开它。
          const cfg = loadAgentConfig(STATE_DIR)
          if (cfg.yi_brain && cfg.yi_brain.quiet !== true) {
            saveAgentConfig(STATE_DIR, { ...cfg, yi_brain: { ...cfg.yi_brain, quiet: true } })
            handQuietUpdated = true
          }
        }
        const state = applied ? applied.state : inspectMacosQuietState(quietDeps)
        const cfg = loadAgentConfig(STATE_DIR)
        const isHand = cfg.yi_brain !== undefined
        const handQuiet = cfg.yi_brain?.quiet === true
        const ok = applied ? applied.ok : true
        if (applied && !applied.ok) process.exitCode = 1
        if (args.json) {
          console.log(JSON.stringify({
            ok, applied: !!applied, ...state, isHand, handQuiet, handQuietUpdated,
            ...(applied?.error ? { error: applied.error } : {}),
            protections: MACOS_QUIET_PROTECTIONS,
          }))
          return
        }
        if (!state.supported) {
          console.log('这台不是 macOS —— 崩溃对话框 / taskpolicy 两项不适用;非交互的委派环境照样生效。')
        } else if (state.crashDialogSuppressed) {
          console.log(`✅ 崩溃对话框已关(CrashReporter DialogType=${state.dialogType})`)
        } else {
          console.log(`✗ 崩溃对话框还会弹(CrashReporter DialogType=${state.dialogType ?? '未设置'})`)
        }
        if (applied && !applied.ok) console.error(`✗ 关崩溃对话框失败:${applied.error ?? '未知错误'}`)
        if (!isHand) console.log('· 这台还不是手(没有 yi_brain)—— 用 wechat-cc hand relay-join <uri> --quiet 接到大脑')
        else if (handQuietUpdated) console.log('· 已给这只手打开 quiet(yi_brain.quiet: true)—— 重启 daemon 生效:wechat-cc service stop && wechat-cc service start')
        else console.log(handQuiet ? '· 这只手已是 quiet(yi_brain.quiet: true)' : '· 这只手还没开 quiet —— wechat-cc hand quiet-macos --apply')
        console.log('\n静音后台手的四件保护:')
        MACOS_QUIET_PROTECTIONS.forEach((p, i) => console.log(`  ${i + 1}. ${p}`))
        if (!applied && state.supported && !state.crashDialogSuppressed) console.log('\n要打开:wechat-cc hand quiet-macos --apply')
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err)
        if (args.json) { console.log(JSON.stringify({ ok: false, error: msg })); process.exitCode = 1; return }
        console.error(`hand quiet-macos failed: ${msg}`); process.exit(1)
      }
    },
  })
}

export const handCmd = defineCommand({
  // Smooth path: `hand invite` on the hand → `hand join <code>` on the brain.
  // Manual path (no daemon needed on the hand yet): `hand add` + `hand accept`.
  meta: { name: 'hand', description: 'Multi-machine (一个大脑多手): pair a brain with hands. Smooth: hand invite → hand join <code>' },
  subCommands: {
    invite: handInviteCmd, join: handJoinCmd, list: handListCmd, ping: handPingCmd, add: handAddCmd, accept: handAcceptCmd,
    'relay-invite': handRelayInviteCmd, 'relay-join': createHandRelayJoinCmd(), revoke: handRevokeCmd,
    mine: handMineCmd, 'keep-local': handKeepLocalCmd,
    'quiet-macos': createHandQuietMacosCmd(),
  },
})
