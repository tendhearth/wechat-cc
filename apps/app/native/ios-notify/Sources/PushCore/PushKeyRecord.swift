import Foundation

/// app 写进共享钥匙串的推送密钥记录:{"v":1,"key":"<base64url 32 字节>","lang":"en"|"zh-Hans"|null}(src/push/key-store.ts)。
public struct PushKeyRecord {
  public let key: Data
  public let lang: String?

  public static func parse(_ s: String) -> PushKeyRecord? {
    guard let d = s.data(using: .utf8),
          let o = (try? JSONSerialization.jsonObject(with: d)) as? [String: Any],
          let v = PushCrypto.number(o["v"]), v.doubleValue == 1,
          let k = o["key"] as? String, let key = Base64URL.decode(k), key.count == 32 else { return nil }
    let lang = o["lang"] as? String
    return PushKeyRecord(key: key, lang: (lang == "en" || lang == "zh-Hans") ? lang : nil)
  }
}

public struct ComputerPushKey {
  public let computerId: String
  public let deviceId: String
  public let record: PushKeyRecord

  public static func parse(_ s: String) -> [ComputerPushKey]? {
    guard let o = (try? JSONSerialization.jsonObject(with: Data(s.utf8))) as? [String: Any],
          let v = PushCrypto.number(o["v"]), v.doubleValue == 2,
          let entries = o["entries"] as? [Any], entries.count <= 10 else { return nil }
    var ids = Set<String>()
    var keys = Set<Data>()
    return entries.compactMap { raw in
      guard let entry = raw as? [String: Any],
            let computer = entry["computerId"] as? String, computer.range(of: #"\Ar[a-z2-7]{26}\z"#, options: .regularExpression) != nil,
            let device = entry["deviceId"] as? String, device.range(of: #"\A[a-f0-9]{8}\z"#, options: .regularExpression) != nil,
            let encoded = entry["key"] as? String, let key = Base64URL.decode(encoded), key.count == 32,
            !ids.contains(computer), !keys.contains(key) else { return nil }
      let lang = entry["lang"] as? String
      guard lang == "en" || lang == "zh-Hans" || entry["lang"] is NSNull else { return nil }
      ids.insert(computer); keys.insert(key)
      return ComputerPushKey(computerId: computer, deviceId: device, record: PushKeyRecord(key: key, lang: lang))
    }
  }
}
