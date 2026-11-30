package com.tendhearth.app.push

import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * 消息服务的整条决定(TendhearthMessagingService 只负责读密钥、去重存储与发通知),与 Swift 的 ResolverTests 对齐:
 * 任何一步不成立 ⇒ 中性占位,从不显示载荷里的原始标题 / 正文;去重键只在解开且合 PushPlaintext 之后才算。
 */
class ResolverTest {
  private val v = loadJson("packages/protocol/vectors/push.json")
  private val strings: Map<String, Map<String, String>> = loadJson("apps/app/native/push-strings.json").let { o ->
    o.keySet().associateWith { lang -> o.getJSONObject(lang).let { t -> t.keySet().associateWith { t.getString(it) } } }
  }
  private fun case(name: String): JSONObject {
    val cases = v.getJSONArray("cases")
    return (0 until cases.length()).map { cases.getJSONObject(it) }.first { it.getString("name") == name }
  }
  private fun record(lang: String? = "en", token: String = v.getString("deviceToken")) = PushKeyRecord(PushCrypto.deriveKey(token), lang)
  private fun resolve(c: JSONObject, rec: PushKeyRecord?, system: String = "en-US", seen: (String) -> Boolean = { false }): Pair<PushResolution, List<String>> {
    val asked = mutableListOf<String>()
    val r = PushResolver.resolve(rec, c.getJSONObject("sealed").toString(), system, c.getLong("now"), strings) { asked.add(it); seen(it) }
    return r to asked
  }

  @Test fun okShowsLocalisedDisplayAndAsksDedupeWithVectorKey() {
    val c = case("ok")
    val (r, asked) = resolve(c, record())
    assertEquals(PushPresenter.display(PushMessage.parse(c.getJSONObject("payload"))!!, "en", strings), r.display)
    assertFalse(r.duplicate)
    assertEquals(listOf(c.getString("dedupeKey")), asked)
    assertEquals("decide", r.display.channel)
  }

  @Test fun duplicateIsFlagged() {
    val (r, _) = resolve(case("ok"), record()) { true }
    assertTrue(r.duplicate)
  }

  @Test fun recordLangWinsThenSystem() {
    val c = case("ok")
    assertEquals("需要你批准", resolve(c, record(lang = "zh-Hans")).first.display.title)
    assertEquals("Needs your approval", resolve(c, record(lang = "en"), system = "zh-Hans-CN").first.display.title)
    assertEquals("需要你批准", resolve(c, record(lang = null), system = "zh-Hans-CN").first.display.title)
    assertEquals("CC 有新动态", resolve(case("auth-wrong-key"), null, system = "zh-Hans-CN").first.display.body)
    assertEquals("CC 有新动态", resolve(case("auth-tampered"), record(lang = "zh-Hans")).first.display.body)
  }

  @Test fun everyFailureIsThePlaceholderAndNeverTouchesDedupe() {
    val placeholder = PushPresenter.placeholder("en", strings)
    val failures = listOf(
      "ok" to null,                                      // 没有密钥记录
      "ok" to record(token = "someone-else"),            // 错钥
      "auth-tampered" to record(),
      "stale-past-61min" to record(),
      "stale-future-11min" to record(),
      "malformed-v2" to record(),
      "invalid-kind" to record(),                        // 解开了,但明文不合 PushPlaintext
    )
    for ((name, rec) in failures) {
      val (r, asked) = resolve(case(name), rec)
      assertEquals(name, placeholder, r.display)
      assertFalse(name, r.duplicate)
      assertEquals(name, emptyList<String>(), asked)
      assertEquals(name, null, r.display.deepLink)
    }
    // data 里没有 wcc / wcc 不是 JSON 对象
    for (wcc in listOf(null, "x", "[1]", "")) {
      val r = PushResolver.resolve(record(), wcc, "en", 0, strings) { throw AssertionError("dedupe asked for $wcc") }
      assertEquals(placeholder, r.display)
    }
  }

  @Test fun computerKeysSelectAuthenticatedComputerAndScopeReplay() {
    val a = "r" + "a".repeat(26)
    val b = "r" + "b".repeat(26)
    val entries = requireNotNull(ComputerPushKey.parse("""
      {"v":2,"entries":[{"computerId":"$a","deviceId":"aaaaaaaa","lang":"en","key":"${java.util.Base64.getUrlEncoder().withoutPadding().encodeToString(record(token = "wrong").key)}"},
        {"computerId":"invalid","deviceId":"cccccccc","lang":"en","key":"invalid"},
        {"computerId":"$b","deviceId":"bbbbbbbb","lang":null,"key":"${java.util.Base64.getUrlEncoder().withoutPadding().encodeToString(record().key)}"}]}
    """.trimIndent()))
    assertEquals(2, entries.size)
    val seen = mutableSetOf<String>()
    val receipts = mutableListOf<PushDelivery>()
    val id = "bfcf5a46-50be-494a-b1d8-7072ab3d6809"
    fun receive(name: String, keys: List<ComputerPushKey>?, legacy: PushKeyRecord? = null): PushResolution {
      val c = case(name)
      return PushResolver.resolve(keys, legacy, c.getJSONObject("sealed").toString(), "en", c.getLong("now"), strings, { receipts.add(it); id }) { !seen.add(it) }
    }

    val first = receive("ok", entries)
    assertEquals("tendhearth://push-open?deliveryId=$id", first.display.deepLink)
    assertEquals(b, receipts.single().computerId)
    assertEquals("bbbbbbbb", receipts.single().deviceId)
    assertEquals(case("ok").getLong("now"), receipts.single().receivedAt)
    assertEquals(case("ok").getJSONObject("sealed").toString(), receipts.single().proof)
    assertFalse(first.duplicate)
    assertTrue(receive("ok", entries).duplicate)
    assertTrue(seen.all { it.startsWith("$b:bbbbbbbb:") })
    assertEquals(null, receive("ok", entries.take(1)).display.deepLink)
    assertEquals(null, receive("stale-past-61min", entries).display.deepLink)
    assertEquals(null, receive("ok", emptyList()).display.deepLink)
    assertEquals(1, receipts.size)
    val legacy = receive("ok", null, record())
    assertFalse(legacy.display.deepLink!!.contains("computerId"))
    assertFalse(legacy.duplicate)
    assertTrue(first.display.notificationId != legacy.display.notificationId)
  }

  @Test fun neverEnabledAndDisabledAfterRescanUseOriginalLegacyLink() {
    val vector = case("ok")
    val wcc = vector.getJSONObject("sealed").toString()
    val now = vector.getLong("now")
    val old = record(token = "old")
    val stale = listOf(ComputerPushKey("r" + "b".repeat(26), "bbbbbbbb", old))
    val store: (PushDelivery) -> String = { throw AssertionError("legacy receipt") }
    fun receive(computers: List<ComputerPushKey>?, legacy: PushKeyRecord) =
      PushResolver.resolve(computers, legacy, wcc, "en", now, strings, store) { false }.display.deepLink
    val expected = PushMessage.parse(vector.getJSONObject("payload"))!!.deepLink()
    assertEquals(expected, receive(null, record()))
    assertEquals(null, receive(stale, record()))
    assertEquals(null, receive(emptyList(), old))
    assertEquals(expected, receive(emptyList(), record()))
  }

  @Test fun nativeDeliveryStoreBoundsRetentionByCountAndAge() {
    val vector = case("ok")
    val receipt = PushDelivery("r" + "b".repeat(26), "bbbbbbbb", vector.getJSONObject("sealed").toString(), vector.getLong("now"))
    var stored: String? = null
    for (n in 0..40) stored = receipt.store("new-$n", stored)
    assertEquals(32, JSONObject(stored!!).length())
    val late = receipt.copy(receivedAt = receipt.receivedAt + PushDedupe.TTL_MS + 1)
    val pruned = JSONObject(late.store("latest", stored))
    assertEquals(setOf("latest"), pruned.keySet())
    assertEquals(receipt.proof, pruned.getJSONObject("latest").getString("proof"))
  }

  @Test fun phoneJoinVectorOnlyRoutesWithAnAuthenticatedComputer() {
    val c = case("ok-phone-join")
    val computer = "r" + "b".repeat(26)
    val id = "bfcf5a46-50be-494a-b1d8-7072ab3d6809"
    val entry = ComputerPushKey(computer, "bbbbbbbb", record(lang = "zh-Hans"))
    val proof = c.getJSONObject("sealed").toString()
    val now = c.getLong("now")
    var stored: PushDelivery? = null
    val result = PushResolver.resolve(listOf(entry), null, proof, "en", now, strings,
      storeDelivery = { stored = it; id }, phoneJoinsEnabled = true) { false }
    assertEquals("decide", result.display.channel)
    assertEquals("连接新手机", result.display.title)
    assertEquals("打开 App 查看请求", result.display.body)
    assertEquals("tendhearth://push-open?deliveryId=$id", result.display.deepLink)
    assertEquals(PushDelivery(computer, "bbbbbbbb", proof, now), stored)
    assertEquals(null, resolve(c, record()).first.display.deepLink)
    val disabled = PushResolver.resolve(listOf(entry), null, c.getJSONObject("sealed").toString(), "en", c.getLong("now"), strings) { false }
    assertEquals(null, disabled.display.deepLink)
  }

  @Test fun placeholderUsesRecordLang() {
    assertEquals(PushResolution(PushPresenter.placeholder("zh-Hans", strings), false), PushResolver.placeholder(record(lang = "zh-Hans"), "en", strings))
  }
}
