package com.tendhearth.app.push

import org.json.JSONObject

/** app 写进 expo-secure-store 的推送密钥记录:{"v":1,"key":"<base64url 32 字节>","lang":"en"|"zh-Hans"|null}(src/push/key-store.ts)。 */
class PushKeyRecord(val key: ByteArray, val lang: String?) {
  companion object {
    fun parse(s: String): PushKeyRecord? = try {
      val o = JSONObject(s)
      val v = o.opt("v")
      val key = (o.opt("key") as? String)?.let { Base64Url.decode(it) }
      if (v !is Number || v.toDouble() != 1.0 || key == null || key.size != 32) null
      else PushKeyRecord(key, (o.opt("lang") as? String)?.takeIf { it == "en" || it == "zh-Hans" })
    } catch (e: Exception) {
      null
    }
  }
}

data class ComputerPushKey(val computerId: String, val deviceId: String, val record: PushKeyRecord) {
  companion object {
    private val COMPUTER = Regex("r[a-z2-7]{26}")
    private val DEVICE = Regex("[a-f0-9]{8}")

    fun parse(raw: String): List<ComputerPushKey>? {
      val obj = try { JSONObject(raw) } catch (e: Exception) { return null }
      val v = obj.opt("v")
      val entries = obj.optJSONArray("entries") ?: return null
      if (v !is Number || v.toDouble() != 2.0 || entries.length() > 10) return null
      val ids = mutableSetOf<String>()
      val keys = mutableSetOf<List<Byte>>()
      return (0 until entries.length()).mapNotNull { i ->
        val entry = entries.optJSONObject(i) ?: return@mapNotNull null
        val computer = entry.opt("computerId") as? String ?: return@mapNotNull null
        val device = entry.opt("deviceId") as? String ?: return@mapNotNull null
        val key = (entry.opt("key") as? String)?.let { Base64Url.decode(it) } ?: return@mapNotNull null
        val lang = entry.opt("lang")
        if (!COMPUTER.matches(computer) || !DEVICE.matches(device) || key.size != 32 ||
          (lang != "en" && lang != "zh-Hans" && lang != JSONObject.NULL) ||
          computer in ids || key.toList() in keys) return@mapNotNull null
        ids.add(computer)
        keys.add(key.toList())
        ComputerPushKey(computer, device, PushKeyRecord(key, lang as? String))
      }
    }
  }
}
