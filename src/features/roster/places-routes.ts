import { RecapSettingsRequest, PlaceOutlineRequest, LabsRequest, PlaceMapPinRequest, PlaceHideRequest, PlaceMoveRequest, PlaceSeenRequest, PlaceAnswerRequest } from '@wechat-cc/protocol'
import type { InternalApiDeps, RouteTable } from '../../daemon/internal-api/types'
import { readFailure } from './routes'

export function placesRoutes(deps: Pick<InternalApiDeps, 'places' | 'log' | 'standingGoalsForDevice'>): RouteTable {
  const unavailable = { status: 503, body: { error: 'unavailable' } }
  const labOff = { status: 409, body: { error: 'lab_off' } }
  return {
    'GET /v1/settings/recap': (_query, _body, caller) => {
      if (caller?.origin !== 'operator') return { status: 403, body: { error: 'forbidden' } }
      if (!deps.places?.recapEnabled) return unavailable
      return { status: 200, body: { ok: true, recap: deps.places.recapEnabled() } }
    },
    'POST /v1/settings/recap': (_query, body, caller) => {
      if (caller?.origin !== 'operator') return { status: 403, body: { error: 'forbidden' } }
      const input = RecapSettingsRequest.safeParse(body)
      if (!input.success) return { status: 400, body: { error: 'invalid' } }
      if (!deps.places?.setRecapEnabled) return unavailable
      try { deps.places.setRecapEnabled(input.data.recap) } catch { return unavailable }
      return { status: 200, body: { ok: true, recap: input.data.recap } }
    },
    'POST /v1/labs': (_query, body, caller) => {
      if (caller?.origin !== 'operator') return { status: 403, body: { error: 'forbidden' } }
      const input = LabsRequest.safeParse(body)
      if (!input.success) return { status: 400, body: { error: 'invalid' } }
      try {
        const { placeMap } = input.data
        return deps.places?.setPlaceMap(placeMap) ? { status: 200, body: { ok: true, placeMap } } : unavailable
      } catch {
        deps.log?.('PLACES', 'labs settings unavailable')
        return unavailable
      }
    },
    'POST /v1/places/map/pin': async (_query, body, caller) => {
      if (caller?.origin !== 'operator') return { status: 403, body: { error: 'forbidden' } }
      if (!deps.places) return unavailable
      if (!deps.places.placeMapEnabled()) return labOff
      const input = PlaceMapPinRequest.safeParse(body)
      if (!input.success) return { status: 400, body: { error: 'invalid' } }
      try {
        const error = await deps.places.pin(input.data)
        if (error === 'lab_off') return labOff
        if (error) return { status: error === 'place_map_item_fixed' ? 409 : 404, body: { error } }
        return { status: 200, body: { ok: true } }
      } catch {
        deps.log?.('PLACES', 'unavailable')
        return unavailable
      }
    },
    'POST /v1/places/map/outline': async (_query, body, caller) => {
      if (caller?.origin !== 'operator') return { status: 403, body: { error: 'forbidden' } }
      if (!deps.places) return unavailable
      if (!deps.places.placeMapEnabled()) return labOff
      const input = PlaceOutlineRequest.safeParse(body)
      if (!input.success) return { status: 400, body: { error: 'invalid' } }
      try {
        const result = await deps.places.startOutline?.(input.data.key)
        if (!result || result === 'unavailable') return unavailable
        if (result === 'lab_off') return labOff
        if (result === 'place_not_found') return { status: 404, body: { error: result } }
        if (result === 'outline_quota') return { status: 409, body: { error: result } }
        return { status: 200, body: result }
      } catch {
        deps.log?.('PLACE_OUTLINE', 'unavailable')
        return unavailable
      }
    },
    'GET /v1/places/map': async (query, _body, caller) => {
      if (caller?.origin !== 'operator') return { status: 403, body: { error: 'forbidden' } }
      if (!deps.places) return unavailable
      try {
        if (!deps.places.placeMapEnabled()) return labOff
        const result = await deps.places.map(query.get('key') ?? '', query.get('outline') === '1')
        if (!deps.places.placeMapEnabled()) return labOff
        return result ? { status: 200, body: result } : { status: 404, body: { error: 'place_not_found' } }
      } catch {
        deps.log?.('PLACES', 'map unavailable')
        return unavailable
      }
    },
    'GET /v1/places': (_query, _body, caller, ctx) => {
      if (caller?.origin !== 'operator' && caller?.origin !== 'device') return { status: 403, body: { error: 'forbidden' } }
      try {
        if (!deps.places) return unavailable
        const places = deps.places.read(caller.origin, caller.frameBudget)
        const body = caller.origin === 'device' && caller.deviceId && deps.standingGoalsForDevice?.(caller.deviceId)
          ? { ...places, version: places.version + '-goals', standingGoals: true }
          : places
        const headers = { etag: body.version }
        return ctx?.headers?.get('if-none-match') === body.version ? { status: 304, body: null, headers } : { status: 200, body, headers }
      } catch (error) {
        deps.log?.('PLACES', `read failed: ${readFailure(error)}`)
        return unavailable
      }
    },
    // 顺序和收起是主人在桌面上定的,只给 operator。
    'POST /v1/places/move': (_query, body, caller) => {
      if (caller?.origin !== 'operator') return { status: 403, body: { error: 'forbidden' } }
      const input = PlaceMoveRequest.safeParse(body)
      if (!input.success) return { status: 400, body: { error: 'invalid' } }
      if (!deps.places) return unavailable
      return deps.places.move(input.data.key, input.data.to) ? { status: 200, body: { ok: true } } : { status: 404, body: { error: 'not_found' } }
    },
    'POST /v1/places/hide': (_query, body, caller) => {
      if (caller?.origin !== 'operator') return { status: 403, body: { error: 'forbidden' } }
      const input = PlaceHideRequest.safeParse(body)
      if (!input.success) return { status: 400, body: { error: 'invalid' } }
      if (!deps.places) return unavailable
      return deps.places.hide(input.data.key, input.data.hidden) ? { status: 200, body: { ok: true } } : { status: 404, body: { error: 'not_found' } }
    },
    // 3c:回答那一行上的问题(挂过去 / 改名 / 不是 / 先不管)。桌面和配对的手机都是主人自己。
    'POST /v1/places/answer': (_query, body, caller) => {
      if (caller?.origin !== 'operator' && caller?.origin !== 'device') return { status: 403, body: { error: 'forbidden' } }
      const input = PlaceAnswerRequest.safeParse(body)
      if (!input.success) return { status: 400, body: { error: 'invalid' } }
      if (!deps.places?.answer) return unavailable
      return deps.places.answer(input.data.id, input.data.answer) ? { status: 200, body: { ok: true } } : { status: 404, body: { error: 'not_found' } }
    },
    // 看过这一行:桌面和手机都是主人自己在看。
    'POST /v1/places/seen': (_query, body, caller) => {
      if (caller?.origin !== 'operator' && caller?.origin !== 'device') return { status: 403, body: { error: 'forbidden' } }
      const input = PlaceSeenRequest.safeParse(body)
      if (!input.success) return { status: 400, body: { error: 'invalid' } }
      if (!deps.places) return unavailable
      return deps.places.seen(input.data.key, caller.origin === 'operator') ? { status: 200, body: { ok: true } } : { status: 404, body: { error: 'not_found' } }
    },
  }
}
