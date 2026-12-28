// 从 cli.ts 逐字搬出(2026-09-27 cli 拆分,spec 2026-09-27-cli-split-design);行为、参数、文案不变。
import { defineCommand } from 'citty'
import { STATE_DIR } from '../../lib/config'
// ── 觅食台 social surface — wechat-cc social enable ──

// `enable` is a one-toggle onramp: sets social_enabled + fills in the two
// other social-boot settings ONLY when absent (merge-persist, same
// read-modify-write idiom as self-agent-id.ts). No `disable` — turning
// social off is an operator-config edit, not part of this onramp.
const socialEnableCmd = defineCommand({
  meta: { name: 'enable', description: '一键开启觅食台社交(merge-persist,不覆盖已有设置)' },
  args: {
    status: { type: 'boolean', description: '只打印当前三项设置,不写入' },
  },
  async run({ args }) {
    const { cmdSocialEnable } = await import('../social-enable.ts')
    cmdSocialEnable(STATE_DIR, { status: Boolean(args.status) })
  },
})

export const socialCmd = defineCommand({
  meta: { name: 'social', description: '觅食台社交 — enable (开启)' },
  subCommands: {
    enable: socialEnableCmd,
  },
})
