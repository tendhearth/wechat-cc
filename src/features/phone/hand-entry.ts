import type { DeskHttpHandler } from '../../app/yi-hub'
import { DESK_HTTP_MAX_BYTES, type DeskHttpResponse } from '../../domain/yi-protocol'

const ALLOWED_REQ_HEADERS = ['content-type', 'accept', 'if-none-match', 'x-request-id'] as const
const ALLOWED_RES_HEADERS = ['content-type', 'etag', 'cache-control', 'content-disposition', 'x-content-type-options'] as const

function pickHeaders(source: Headers, allow: readonly string[]): Record<string, string> | undefined {
  const out: Record<string, string> = {}
  let hasAny = false
  for (const name of allow) {
    const val = source.get(name)
    if (val !== null) {
      out[name] = val
      hasAny = true
    }
  }
  return hasAny ? out : undefined
}

function isBinaryContentType(contentType: string | null): boolean {
  if (!contentType) return false
  const ct = contentType.split(';', 1)[0]!.trim().toLowerCase()
  return ct.startsWith('image/')
    || ct.startsWith('audio/')
    || ct.startsWith('video/')
    || ct === 'application/octet-stream'
    || ct === 'application/pdf'
}

/**
 * 家里侧的手桌面主入口 (`desk/http` RPC handler)。
 * - 调用前后都查一遍 `isOwnActive(handId)`:帮手电脑 / 撤销后一律拒 (`not_own`)，在途响应在落网之前撤回后也丢弃。
 * - 只经 `settingsPanel.handleHandRequest` 跑手机同一套白名单 (`PHONE_ROUTES` + `_via=tunnel`)，不开放本机/局域网专属路由。
 */
export function makeHandEntryHome(deps: {
  isOwnActive: (handId: string) => boolean
  handleHandRequest: (req: Request) => Promise<Response>
  log?: (tag: string, line: string) => void
}): DeskHttpHandler {
  return async (handId, req): Promise<DeskHttpResponse> => {
    if (!deps.isOwnActive(handId)) return { ok: false, error: 'not_own' }

    let url: URL
    try {
      url = new URL(req.path, 'http://hand.local')
    } catch {
      return { ok: false, error: 'bad_request' }
    }
    if (url.origin !== 'http://hand.local') return { ok: false, error: 'bad_request' }

    let bodyInit: Uint8Array | string | undefined
    if (req.method !== 'GET' && req.method !== 'DELETE') {
      if (req.bodyBase64 !== undefined) {
        try {
          const buf = Buffer.from(req.bodyBase64, 'base64')
          if (buf.byteLength > DESK_HTTP_MAX_BYTES) return { ok: false, error: 'payload_too_large' }
          bodyInit = buf
        } catch {
          return { ok: false, error: 'bad_request' }
        }
      } else if (req.body !== undefined) {
        if (Buffer.byteLength(req.body, 'utf8') > DESK_HTTP_MAX_BYTES) return { ok: false, error: 'payload_too_large' }
        bodyInit = req.body
      }
    }

    const reqHeaders = new Headers()
    if (req.headers) {
      for (const name of ALLOWED_REQ_HEADERS) {
        const val = req.headers[name] ?? req.headers[name.toLowerCase()]
        if (typeof val === 'string' && val.length <= 2048) reqHeaders.set(name, val)
      }
    }

    let res: Response
    try {
      const request = new Request(url.toString(), {
        method: req.method,
        headers: reqHeaders,
        ...(bodyInit !== undefined ? { body: bodyInit as BodyInit } : {}),
      })
      res = await deps.handleHandRequest(request)
    } catch (e) {
      deps.log?.('HAND_ENTRY', `${handId} ${req.method} ${url.pathname} failed: ${e instanceof Error ? e.message : String(e)}`)
      return { ok: false, error: 'internal' }
    }

    // 撤销可能就发生在 await handleHandRequest 期间 —— 回传之前再核一遍，决不把在途数据送出家门。
    if (!deps.isOwnActive(handId)) return { ok: false, error: 'not_own' }

    const resHeaders = pickHeaders(res.headers, ALLOWED_RES_HEADERS)
    if (res.status === 204 || res.status === 304) {
      return { ok: true, status: res.status, ...(resHeaders ? { headers: resHeaders } : {}) }
    }

    const buf = Buffer.from(await res.arrayBuffer())
    if (buf.byteLength > DESK_HTTP_MAX_BYTES) return { ok: false, error: 'payload_too_large' }

    // 再核一次（arrayBuffer 也可能是异步流）
    if (!deps.isOwnActive(handId)) return { ok: false, error: 'not_own' }

    if (isBinaryContentType(res.headers.get('content-type'))) {
      return {
        ok: true,
        status: res.status,
        ...(resHeaders ? { headers: resHeaders } : {}),
        bodyBase64: buf.toString('base64'),
      }
    }
    return {
      ok: true,
      status: res.status,
      ...(resHeaders ? { headers: resHeaders } : {}),
      body: buf.toString('utf8'),
    }
  }
}
