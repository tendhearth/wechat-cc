/**
 * sendImageOnce —— 不靠 daemon 主线程、发一张图给一个 chat(卡死看门狗线程用,设计稿 2026-12-07 §2.2 第 2–3 步)。
 *
 * 主线程卡死时 ilink adapter(在主线程上)动不了。这里跟 sendReplyOnce 一样从磁盘读账号 token 和 context_token
 * (lib/send-reply.ts 的 resolveReplyRoute),再走同一条出站图片路径:CDN 上传(buildMediaItemFromFile,经 wechatFetch,
 * 海外机器自动经出口代理)+ ilink sendmessage。消息形状和 ilink-glue.ts 的 sendFile 一样。
 *
 * 只给看门狗发「卡住时的屏幕截图」用,只发给主人(speech-send 守卫登记为 primitive)。从不抛。
 */
import { ilinkSendMessage } from '../../lib/ilink'
import { resolveReplyRoute } from '../../lib/send-reply'
import { STATE_DIR } from '../../lib/config'
import { buildMediaItemFromFile } from '../media'

export type SendImageResult = { ok: true; account: string } | { ok: false; error: string }

export interface SendImageSeams {
  buildItem?: typeof buildMediaItemFromFile
  send?: typeof ilinkSendMessage
}

export async function sendImageOnce(chatId: string, filePath: string, stateDir: string = STATE_DIR, seams: SendImageSeams = {}): Promise<SendImageResult> {
  const route = resolveReplyRoute(chatId, stateDir)
  if (!route.ok) return route
  const { account, contextToken } = route
  try {
    const item = await (seams.buildItem ?? buildMediaItemFromFile)(filePath, chatId, account.baseUrl, account.token, stateDir)
    await (seams.send ?? ilinkSendMessage)(account.baseUrl, account.token, {
      to_user_id: chatId,
      message_type: 2,
      message_state: 2,
      item_list: [item],
      context_token: contextToken,
    })
    return { ok: true, account: account.id }
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) }
  }
}
