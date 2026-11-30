import XCTest
@testable import PushCore

/// 扩展的整条决定(NotificationService 只负责钥匙串、去重存储与交付):
/// 任何一步不成立 ⇒ 中性占位,从不显示载荷里的原始标题 / 正文;去重键只在解开且合形状之后才算。
final class ResolverTests: XCTestCase {
  var v: [String: Any] = [:]
  var s: PushPresenter.Strings = [:]
  override func setUpWithError() throws {
    v = try loadJSON("packages/protocol/vectors/push.json")
    s = try loadJSON("apps/app/native/push-strings.json").mapValues { $0 as! [String: String] }
  }
  func vcase(_ name: String) -> [String: Any] { (v["cases"] as! [[String: Any]]).first { $0["name"] as? String == name }! }
  func record(lang: String? = "en", token: String? = nil) -> PushKeyRecord {
    PushKeyRecord(key: PushCrypto.deriveKey(deviceToken: token ?? v["deviceToken"] as! String), lang: lang)
  }
  func resolve(_ c: [String: Any], record: PushKeyRecord?, preferred: [String] = ["en-US"], seen: @escaping (String) -> Bool = { _ in false }) -> (PushResolution, [String]) {
    var asked: [String] = []
    let r = PushResolver.resolve(record: record, sealed: c["sealed"], preferred: preferred, nowMs: (c["now"] as! NSNumber).int64Value, strings: s) { k in asked.append(k); return seen(k) }
    return (r, asked)
  }

  func testOkShowsLocalisedDisplayAndAsksDedupeWithVectorKey() {
    let c = vcase("ok")
    let (r, asked) = resolve(c, record: record())
    let m = PushMessage.parse(c["payload"] as! [String: Any])!
    XCTAssertEqual(r.display, PushPresenter.display(m, lang: "en", strings: s))
    XCTAssertFalse(r.duplicate)
    XCTAssertEqual(asked, [c["dedupeKey"] as! String])
  }

  func testDuplicateIsFlaggedButStillDisplayed() {
    let c = vcase("ok")
    let (r, _) = resolve(c, record: record(), seen: { _ in true })
    XCTAssertTrue(r.duplicate)
    XCTAssertEqual(r.display.category, "th.approval")
  }

  func testRecordLangWinsThenSystem() {
    let c = vcase("ok")
    XCTAssertEqual(resolve(c, record: record(lang: "zh-Hans")).0.display.title, "需要你批准")
    XCTAssertEqual(resolve(c, record: record(lang: nil), preferred: ["zh-Hans-CN"]).0.display.title, "需要你批准")
    XCTAssertEqual(resolve(vcase("auth-wrong-key"), record: nil, preferred: ["zh-Hans-CN"]).0.display.body, "CC 有新动态")
  }

  func testEveryFailureIsThePlaceholderAndNeverTouchesDedupe() {
    let placeholder = PushPresenter.placeholder(lang: "en", strings: s)
    let failures: [(String, PushKeyRecord?)] = [
      ("ok", nil),                                               // 没有密钥记录
      ("ok", record(token: "someone-else")),                    // 错钥
      ("auth-tampered", record()),
      ("stale-past-61min", record()),
      ("stale-future-11min", record()),
      ("malformed-v2", record()),
      ("invalid-kind", record()),                                // 解开了,但明文不合 PushPlaintext
    ]
    for (name, rec) in failures {
      let (r, asked) = resolve(vcase(name), record: rec)
      XCTAssertEqual(r.display, placeholder, name)
      XCTAssertFalse(r.duplicate, name)
      XCTAssertEqual(asked, [], name)
    }
    // 载荷里根本没有 wcc / wcc 形状不对
    XCTAssertEqual(PushResolver.resolve(record: record(), sealed: nil, preferred: [], nowMs: 0, strings: s) { _ in XCTFail(); return false }.display, placeholder)
    XCTAssertEqual(PushResolver.resolve(record: record(), sealed: "x", preferred: [], nowMs: 0, strings: s) { _ in XCTFail(); return false }.display, placeholder)
  }

  func testComputerKeysSelectAuthenticatedComputerAndScopeReplay() throws {
    let a = "r" + String(repeating: "a", count: 26)
    let b = "r" + String(repeating: "b", count: 26)
    let raw = """
      {"v":2,"entries":[{"computerId":"\(a)","deviceId":"aaaaaaaa","lang":"en","key":"\(Base64URL.encode(record(token: "wrong").key))"},
        {"computerId":"invalid","deviceId":"cccccccc","lang":"en","key":"invalid"},
        {"computerId":"\(b)","deviceId":"bbbbbbbb","lang":"zh-Hans","key":"\(Base64URL.encode(record().key))"}]}
      """
    let entries = try XCTUnwrap(ComputerPushKey.parse(raw))
    XCTAssertEqual(entries.count, 2)
    var seen = Set<String>()
    func receive(_ name: String, _ keys: [ComputerPushKey]?, legacy: PushKeyRecord? = nil) -> PushResolution {
      let c = vcase(name)
      return PushResolver.resolve(computers: keys, legacy: legacy, sealed: c["sealed"], preferred: ["en"], nowMs: (c["now"] as! NSNumber).int64Value,
                                  strings: s) { !seen.insert($0).inserted }
    }
    let first = receive("ok", entries)
    XCTAssertEqual(first.display.route?["computerId"], b)
    XCTAssertEqual(first.display.route?["deviceId"], "bbbbbbbb")
    XCTAssertTrue(first.display.thread?.hasPrefix(b + ":") == true)
    XCTAssertFalse(first.duplicate)
    XCTAssertTrue(receive("ok", entries).duplicate)
    XCTAssertTrue(seen.allSatisfy { $0.hasPrefix(b + ":bbbbbbbb:") })
    XCTAssertNil(receive("ok", Array(entries.prefix(1))).display.route)
    XCTAssertNil(receive("stale-past-61min", entries).display.route)
    XCTAssertNil(receive("ok", []).display.route)
    let legacy = receive("ok", nil, legacy: record())
    XCTAssertNil(legacy.display.route?["computerId"])
    XCTAssertEqual(legacy.display.category, "th.approval")
    XCTAssertFalse(legacy.duplicate)
  }

  func testNeverEnabledAndDisabledAfterRescanUseLegacyVector() {
    let vector = vcase("ok")
    let now = (vector["now"] as! NSNumber).int64Value
    let staleKeys = ComputerPushKey.parse("""
      {"v":2,"entries":[{"computerId":"rbbbbbbbbbbbbbbbbbbbbbbbbbb","deviceId":"bbbbbbbb","lang":null,"key":"\(Base64URL.encode(record(token: "old").key))"}]}
      """)!
    XCTAssertEqual(staleKeys.count, 1)
    func receive(_ keys: [ComputerPushKey]?, legacy: PushKeyRecord) -> PushResolution {
      PushResolver.resolve(computers: keys, legacy: legacy, sealed: vector["sealed"], preferred: ["en"],
                           nowMs: now, strings: s, storeDelivery: { _ in XCTFail("legacy receipt"); return nil }) { _ in false }
    }
    XCTAssertEqual(receive(nil, legacy: record()).display.category, "th.approval")
    XCTAssertNil(receive(staleKeys, legacy: record()).display.route)
    XCTAssertNil(receive([], legacy: record(token: "old")).display.route)
    let rescanned = receive([], legacy: record())
    XCTAssertEqual(rescanned.display.category, "th.approval")
    XCTAssertNil(rescanned.display.route?["computerId"])
    XCTAssertNil(rescanned.deliveryId)
  }

  func testNativeDeliveryVectorStoresOnlyAuthenticatedReceiptsAndBoundsRetention() throws {
    let computer = "rbbbbbbbbbbbbbbbbbbbbbbbbbb"
    let keys = try XCTUnwrap(ComputerPushKey.parse("""
      {"v":2,"entries":[{"computerId":"\(computer)","deviceId":"bbbbbbbb","lang":null,"key":"\(Base64URL.encode(record().key))"}]}
      """))
    let id = "bfcf5a46-50be-494a-b1d8-7072ab3d6809"
    var stored: Data?
    var saved: PushDelivery?
    func receive(_ name: String) -> PushResolution {
      let vector = vcase(name)
      return PushResolver.resolve(computers: keys, legacy: nil, sealed: vector["sealed"], preferred: ["en"],
                                  nowMs: (vector["now"] as! NSNumber).int64Value, strings: s, storeDelivery: { record in
        saved = record
        stored = PushDelivery.store(record, id: id, existing: stored)
        return id
      }) { _ in false }
    }
    XCTAssertNil(receive("auth-tampered").deliveryId)
    XCTAssertNil(receive("stale-past-61min").deliveryId)
    XCTAssertNil(stored)
    XCTAssertEqual(receive("ok").deliveryId, id)
    let receipt = try XCTUnwrap(saved)
    XCTAssertEqual(receipt.computerId, computer)
    XCTAssertEqual(receipt.deviceId, "bbbbbbbb")
    XCTAssertEqual(receipt.receivedAt, (vcase("ok")["now"] as! NSNumber).int64Value)
    let proof = try XCTUnwrap(JSONSerialization.jsonObject(with: Data(receipt.proof.utf8)) as? NSDictionary)
    XCTAssertEqual(proof, vcase("ok")["sealed"] as? NSDictionary)
    for n in 0..<40 { stored = PushDelivery.store(receipt, id: "new-\(n)", existing: stored) }
    let retained = try JSONDecoder().decode([String: PushDelivery].self, from: XCTUnwrap(stored))
    XCTAssertEqual(retained.count, 32)
    let late = try XCTUnwrap(PushDelivery(computer: keys[0], sealed: vcase("ok")["sealed"], nowMs: receipt.receivedAt + PushDedupe.ttlMs + 1))
    let pruned = try JSONDecoder().decode([String: PushDelivery].self, from: XCTUnwrap(PushDelivery.store(late, id: id, existing: stored)))
    XCTAssertEqual(Set(pruned.keys), Set([id]))
  }

  func testPhoneJoinVectorOnlyRoutesWithAnAuthenticatedComputer() {
    let c = vcase("ok-phone-join")
    let id = "r" + String(repeating: "b", count: 26)
    let entry = ComputerPushKey(computerId: id, deviceId: "bbbbbbbb", record: record(lang: "zh-Hans"))
    let deliveryId = "bfcf5a46-50be-494a-b1d8-7072ab3d6809"
    let now = (c["now"] as! NSNumber).int64Value
    var stored: PushDelivery?
    let result = PushResolver.resolve(computers: [entry], legacy: nil, sealed: c["sealed"], preferred: [],
                                      nowMs: now, strings: s, storeDelivery: { stored = $0; return deliveryId },
                                      phoneJoinsEnabled: true) { _ in false }
    XCTAssertEqual(result.deliveryId, deliveryId)
    XCTAssertEqual(stored?.computerId, id)
    XCTAssertEqual(stored?.deviceId, "bbbbbbbb")
    XCTAssertEqual(stored?.receivedAt, now)
    XCTAssertEqual(result.display.category, "th.phone_join")
    XCTAssertEqual(result.display.title, "连接新手机")
    XCTAssertEqual(result.display.body, "打开 App 查看请求")
    XCTAssertEqual(result.display.route?["computerId"], id)
    XCTAssertEqual(result.display.route?["kind"], "phone_join")
    XCTAssertNil(result.display.route?["taskId"])
    XCTAssertNil(resolve(c, record: record()).0.display.route)
    let disabled = PushResolver.resolve(computers: [entry], legacy: nil, sealed: c["sealed"], preferred: [],
                                        nowMs: (c["now"] as! NSNumber).int64Value, strings: s) { _ in false }
    XCTAssertNil(disabled.display.route)
  }

  func testPlaceholderResolutionMatchesTimeoutPath() {
    XCTAssertEqual(PushResolver.placeholder(record: record(lang: "zh-Hans"), preferred: ["en"], strings: s),
                   PushResolution(display: PushPresenter.placeholder(lang: "zh-Hans", strings: s), duplicate: false))
  }
}
