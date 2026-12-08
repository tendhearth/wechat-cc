/** 主线程 ↔ 看门狗线程的消息形状。 */

export interface StallWorkerInit {
  /** 8 字节;主线程每秒写 BigInt(Date.now()) 到下标 0。 */
  sab: SharedArrayBuffer
  stateDir: string
  pid: number
  stallMs: number
  tickMs: number
  platform?: NodeJS.Platform
  /** 测试用:报警写进这个文件(一行一条 JSON)而不是发微信。 */
  outboxPath?: string
  /** 测试用:固定机器名,不去问系统。 */
  machineName?: string
}

export type StallWorkerEvent =
  | { type: 'ready' }
  | { type: 'stalled'; stalledForMs: number; waitingOnFile: boolean; frames: string[]; notified: number }
  | { type: 'recovered'; stalledForMs: number; notified: number }
