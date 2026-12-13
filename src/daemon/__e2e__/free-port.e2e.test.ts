/**
 * 沙盒给「配置里必须写死端口」的监听(A2A、乙 hub)挑端口的那个函数。
 *
 * 2026-12-13 合并队列里红过一次(#1212 那一轮,Linux):沙盒重启 daemon 后乙 hub 起不来,
 * `Failed to start server. Is port 35705 in use?`,模块降级,那条用例的 `moduleProblems()` 不为空。
 * 35705 在 Linux 的自动分配范围里(32768–60999)。原来的做法是「绑 0、读出端口、关掉」,拿到的正是这个范围里的端口:
 * 关掉以后内核随时会把它再发给别人 —— 任何一条往外的连接、任何一个绑 0 的监听(internal-api 就绑 0)。
 * 沙盒一轮要重启 daemon 几十次,每次重启这个端口都要空出来再占回去,中间撞上只是概率问题。
 */
import { describe, expect, it } from 'vitest'
import { serve } from '../../lib/runtime/http'
import { FIXED_PORT_MAX, FIXED_PORT_MIN, freePort } from './fake-boundaries'

const bind = (port: number) => serve({ port, hostname: '127.0.0.1', fetch: () => new Response('') })

describe('freePort —— 配死端口用的', () => {
  it('挑的端口在三个平台的自动分配范围之外(Linux 32768 起,macOS / Windows 49152 起)', () => {
    expect(FIXED_PORT_MIN).toBeGreaterThanOrEqual(1024)
    expect(FIXED_PORT_MAX).toBeLessThan(32768)
    for (let i = 0; i < 40; i++) {
      const port = freePort()
      expect(port).toBeGreaterThanOrEqual(FIXED_PORT_MIN)
      expect(port).toBeLessThanOrEqual(FIXED_PORT_MAX)
    }
  })
  it('同一进程里不重复发,发出来的此刻真能绑上', () => {
    const ports = Array.from({ length: 40 }, () => freePort())
    expect(new Set(ports).size).toBe(ports.length)
    for (const port of ports) bind(port).stop(true)
  })
  it('随机到一个被占着的端口就换一个;随机到发过的也换', () => {
    const taken = freePort(), busy = bind(taken)
    try {
      const other = FIXED_PORT_MIN + 7
      const at = (port: number) => (port - FIXED_PORT_MIN + 0.5) / (FIXED_PORT_MAX - FIXED_PORT_MIN + 1)
      // 第一次落在真被占着的端口上(探测失败),第二次落在刚发过的端口上,第三次才是能用的。
      const picks = [at(taken), at(taken), at(other)]
      const port = freePort(() => picks.shift() ?? at(other + 1))
      expect(port).not.toBe(taken)
      expect([other, other + 1]).toContain(port)
    } finally { busy.stop(true) }
  })
  it('范围里一个都拿不到时说清楚,不无限转', () => {
    expect(() => freePort(() => 0, () => { throw new Error('EADDRINUSE') })).toThrow(/freePort.*EADDRINUSE/)
  })
})
