// Decode only our QA PNG artifacts; this does not access the desktop.
import Foundation
import CoreGraphics
import ImageIO
import CryptoKit

// 只有开窗口的那台测试机会用到这份脚本(QA 窗口的截图);与 macmini-ui-protocol.mjs 里 windows: true 的机器一致。
let labRoots = [
  "/Users/homebot": "/Users/homebot/ci/cc-ui-lab/",
]
guard let labRoot = labRoots[NSHomeDirectory()] else {
  preconditionFailure("QA image decoding requires a configured mini account")
}
let realLabRoot = URL(fileURLWithPath: labRoot, isDirectory: true).resolvingSymlinksInPath().path + "/"
var results: [[String: Any]] = []
for argument in CommandLine.arguments.dropFirst() {
  let file = URL(fileURLWithPath: argument).standardizedFileURL.resolvingSymlinksInPath()
  precondition(file.path.hasPrefix(realLabRoot), "QA image must stay inside the mini lab")
  let source = CGImageSourceCreateWithURL(file as CFURL, nil)!
  let image = CGImageSourceCreateImageAtIndex(source, 0, nil)!
  let width = image.width, height = image.height
  precondition(width > 0 && height > 0 && width * height < 20_000_000)
  var pixels = [UInt8](repeating: 0, count: width * height * 4)
  pixels.withUnsafeMutableBytes { bytes in
    let context = CGContext(data: bytes.baseAddress, width: width, height: height, bitsPerComponent: 8,
      bytesPerRow: width * 4, space: CGColorSpaceCreateDeviceRGB(),
      bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue)!
    context.draw(image, in: CGRect(x: 0, y: 0, width: width, height: height))
  }
  var colors = Set<UInt32>()
  for y in stride(from: 0, to: height, by: max(1, height / 64)) {
    for x in stride(from: 0, to: width, by: max(1, width / 64)) {
      let offset = (y * width + x) * 4
      colors.insert(UInt32(pixels[offset]) << 24 | UInt32(pixels[offset+1]) << 16 | UInt32(pixels[offset+2]) << 8 | UInt32(pixels[offset+3]))
    }
  }
  let digest = SHA256.hash(data: Data(pixels)).map { String(format: "%02x", $0) }.joined()
  results.append(["file": file.lastPathComponent, "width": width, "height": height,
    "sampledColors": colors.count, "pixelSHA256": digest])
}
let data = try! JSONSerialization.data(withJSONObject: results, options: [.sortedKeys])
print(String(data: data, encoding: .utf8)!)
