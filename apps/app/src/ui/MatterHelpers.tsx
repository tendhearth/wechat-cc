import { useCallback, useMemo } from 'react'
import type { MatterHelperT } from '@wechat-cc/protocol'
import { matterHelperRows } from '../view/helpers'
import { Helpers } from './Helpers'

/** 任务页里派出去的小助手:名单和它回的话都已经随详情送来,点开不再问电脑。 */
export function MatterHelpers({ helpers }: { helpers: readonly MatterHelperT[] | undefined }) {
  const rows = useMemo(() => matterHelperRows(helpers), [helpers])
  const open = useCallback(async (id: string) => {
    const said = helpers?.find(h => h.id === id)?.said
    return { items: said ? [{ id: 'said', kind: 'said' as const, text: said, at: null }] : [] }
  }, [helpers])
  return <Helpers rows={rows} open={open} />
}
