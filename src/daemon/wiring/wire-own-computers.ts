import type { Db } from '../../lib/db'
import { loadAgentConfig } from '../../lib/agent-config'
import { makeOwnComputers } from '../../adapters/store/own-computers'
import { setOwnComputer } from '../../cli/hand-pairing'
import type { YiHub } from '../../app/yi-hub'
import { configuredYiHandRecords } from '../bootstrap/wire-yi'

export interface OwnComputerControls {
  isActive(handId: string): boolean
  list(): Array<{ id: string; name: string; online: boolean; own: boolean }>
  setOwn(idOrName: string, active: boolean): { ok: true; id: string; name: string; active: boolean; online: boolean } | { ok: false; error: string }
}

/**
 * 家里这台对「这是我用的电脑」(`own_computers`)的统一读写点：
 * - 校验凭据仍与配置里当前的 `yi_hands[].authToken` 对得上（撤销重配后旧授权不继承）；
 * - 关掉某台手时，若它当前连着 `yiHub`，立刻断掉它的实时流。
 */
export function makeOwnComputerControls(deps: {
  stateDir: string
  db: Db
  yiHub?: YiHub
  log: (tag: string, line: string) => void
}): OwnComputerControls {
  const own = makeOwnComputers(deps.db)
  const findHand = (idOrName: string) => {
    const hands = loadAgentConfig(deps.stateDir).yi_hands ?? []
    return hands.find(h => h.handId === idOrName)
      ?? hands.find(h => h.name?.trim() === idOrName)
  }
  const isActive = (handId: string): boolean => {
    const h = findHand(handId)
    return !!h && own.active(handId, h.authToken) !== null
  }
  return {
    isActive,
    list() {
      return configuredYiHandRecords(loadAgentConfig(deps.stateDir)).map(h => ({
        id: h.id,
        name: h.name,
        online: deps.yiHub?.isConnected(h.id) ?? false,
        own: isActive(h.id),
      }))
    },
    setOwn(idOrName, active) {
      const h = findHand(idOrName.trim())
      if (!h) return { ok: false, error: 'unknown_hand' }
      const { name } = setOwnComputer(deps.stateDir, own, h.handId, active)
      const online = deps.yiHub?.isConnected(h.handId) ?? false
      if (!active && online) deps.yiHub?.disconnect(h.handId)
      deps.log('OWN', `hand=${h.handId} active=${active} online=${online}`)
      return { ok: true, id: h.handId, name, active, online }
    },
  }
}
