import { createContext, useContext } from 'react'
import type { Backend } from '../backend/types'
import type { PairingRecord } from '../net/pairing'
import type { Store } from './store'

// 单独成文件:共用的画面(桌面也用,见 src/desktop/)只要这份上下文,不要 BackendProvider 带的那些手机原生模块。
export type BackendContext = { inputScope: string | null; backend: Backend; store: Store; resetDemo(): void; boundPairing: PairingRecord | null; boundEpoch: number; isCurrent?(epoch: number): boolean }
export const BackendCtx = createContext<BackendContext | null>(null)

export function useBackendCtx(): BackendContext {
  const c = useContext(BackendCtx)
  if (!c) throw new Error('BackendProvider missing')
  return c
}
