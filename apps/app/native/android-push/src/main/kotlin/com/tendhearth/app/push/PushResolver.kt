package com.tendhearth.app.push

data class PushResolution(val display: PushDisplay, val duplicate: Boolean)

/**
 * 消息服务的整条决定(spec §7),纯逻辑,JVM 单测覆盖(与 Swift 的 PushResolver 对齐):
 * 没有 / 不合法的密钥记录、data 里没有 wcc、解不开(形状、认证、时间窗)、明文不合 PushPlaintext ⇒ 一律中性占位,
 * 从不回退到载荷里的任何原始文字。去重只在解开且合形状之后才问(`seen` 记下并回答是否见过)。
 */
object PushResolver {
  fun placeholder(record: PushKeyRecord?, systemTag: String, strings: Map<String, Map<String, String>>) =
    PushResolution(PushPresenter.placeholder(PushPresenter.lang(record?.lang, systemTag), strings), false)

  fun resolve(
    record: PushKeyRecord?,
    wcc: String?,
    systemTag: String,
    nowMs: Long,
    strings: Map<String, Map<String, String>>,
    seen: (String) -> Boolean,
  ): PushResolution {
    return authenticated(record, null, wcc, systemTag, nowMs, strings, { null }, seen) ?: placeholder(record, systemTag, strings)
  }

  fun resolve(
    computers: List<ComputerPushKey>?, legacy: PushKeyRecord?, wcc: String?, systemTag: String,
    nowMs: Long, strings: Map<String, Map<String, String>>,
    storeDelivery: (PushDelivery) -> String? = { null }, phoneJoinsEnabled: Boolean = false, seen: (String) -> Boolean,
  ): PushResolution {
    if (computers.isNullOrEmpty()) return resolve(legacy, wcc, systemTag, nowMs, strings, seen)
    for (entry in computers.take(10)) {
      authenticated(entry.record, entry, wcc, systemTag, nowMs, strings, storeDelivery, seen, phoneJoinsEnabled)?.let { return it }
    }
    return placeholder(null, systemTag, strings)
  }

  private fun authenticated(
    record: PushKeyRecord?, computer: ComputerPushKey?, wcc: String?, systemTag: String,
    nowMs: Long, strings: Map<String, Map<String, String>>, storeDelivery: (PushDelivery) -> String?, seen: (String) -> Boolean,
    phoneJoinsEnabled: Boolean = false,
  ): PushResolution? {
    if (record == null || wcc == null) return null
    val opened = PushCrypto.open(record.key, wcc, nowMs) as? PushOpenResult.Ok ?: return null
    val msg = PushMessage.parse(opened.payload) ?: return null
    if (msg.kind == "phone_join" && (!phoneJoinsEnabled || computer == null)) return null
    val lang = PushPresenter.lang(record.lang, systemTag)
    val scope = computer?.let {
      val tag = PushDedupe.key(0.0, record.key.joinToString("") { byte -> "%02x".format(byte) })
      "${it.computerId}:${it.deviceId}:$tag:"
    } ?: ""
    val dup = seen(scope + PushDedupe.key(if (computer == null) msg.ts else 0.0, opened.ct))
    val id = if (computer != null && !dup && wcc.length <= 4096) {
      storeDelivery(PushDelivery(computer.computerId, computer.deviceId, wcc, nowMs))
    } else null
    return PushResolution(PushPresenter.display(msg, lang, strings, computer, id), dup)
  }
}
