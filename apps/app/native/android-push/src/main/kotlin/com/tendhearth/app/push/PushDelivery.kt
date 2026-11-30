package com.tendhearth.app.push

import org.json.JSONObject

/** Only the messaging service writes these records. The app looks them up by opaque ID. */
data class PushDelivery(val computerId: String, val deviceId: String, val proof: String, val receivedAt: Long) {
  fun store(id: String, existing: String?): String {
    val records = try { JSONObject(existing ?: "{}") } catch (e: Exception) { JSONObject() }
    val kept = records.keys().asSequence().mapNotNull { key ->
      val value = records.optJSONObject(key) ?: return@mapNotNull null
      if (value.optLong("receivedAt") < receivedAt - PushDedupe.TTL_MS) null else key to value
    }.sortedWith(compareBy({ it.second.getLong("receivedAt") }, { it.first })).toList().takeLast(31)
    return JSONObject().apply {
      for ((key, value) in kept) put(key, value)
      put(id, JSONObject().put("computerId", computerId).put("deviceId", deviceId)
        .put("proof", proof).put("receivedAt", receivedAt))
    }.toString()
  }

  companion object {
    fun href(id: String) = "tendhearth://push-open?deliveryId=$id"
  }
}
