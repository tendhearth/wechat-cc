fn main() {
  // Tauri embeds the macOS development Dock icon through a cached OUT_DIR
  // asset. Track the sources too so icon changes invalidate that cache.
  println!("cargo:rerun-if-changed=icons");
  println!("cargo:rerun-if-changed=src/matter_notification.m");
  println!("cargo:rerun-if-changed=src/island_native.m");
  if std::env::var("CARGO_CFG_TARGET_OS").as_deref() == Ok("macos") {
    cc::Build::new().file("src/matter_notification.m").flag("-fobjc-arc").flag("-fblocks").compile("matter_notification");
    // 屏幕顶上的小岛:不激活的面板、读屏幕、报鼠标(src/island.rs 是 Rust 这一头)。
    cc::Build::new().file("src/island_native.m").flag("-fobjc-arc").flag("-fblocks").compile("island_native");
    println!("cargo:rustc-link-lib=framework=AppKit");
    // Keep the existing macOS 10.13 development/plugin fallback loadable.
    println!("cargo:rustc-link-arg=-Wl,-weak_framework,UserNotifications");
    println!("cargo:rustc-link-lib=framework=Foundation");
  }
  tauri_build::build()
}
