pub(crate) fn validate(debug: bool, identifier: &str, home: &str, computer: &str) -> Result<(), String> {
    // 只有没人用的那台测试机可以开 QA 窗口:与 apps/desktop/scripts/macmini-ui-protocol.mjs 里 windows: true 的机器一致。
    // 大脑那台(Home’s Mac mini)2026-12-12 起不跑测试;有人在用的那台(xgz’s Mac Mini)不许弹窗,所以都不在这里。
    let allowed_mini = home == "/Users/homebot" && computer == "Homebot’s Mac mini";
    if debug && identifier == "com.tendhearth.cc-motion-qa-20261029" && allowed_mini {
        Ok(())
    } else {
        Err("Embedded UI tests require the dedicated Mac mini and the isolated debug QA application".into())
    }
}

#[cfg(feature = "qa-webdriver")]
pub(crate) fn validate_process(identifier: &str) -> Result<(), String> {
    let output = std::process::Command::new("/usr/sbin/scutil").args(["--get", "ComputerName"])
        .output().map_err(|error| format!("read QA machine identity: {error}"))?;
    if !output.status.success() { return Err("Cannot verify the dedicated QA machine".into()); }
    let computer = String::from_utf8(output.stdout).map_err(|error| error.to_string())?;
    validate(cfg!(debug_assertions), identifier, &std::env::var("HOME").unwrap_or_default(), computer.trim())
}

#[cfg(test)]
#[path = "qa_webdriver_tests.rs"]
mod tests;

#[cfg(all(feature = "qa-webdriver", target_os = "macos"))]
#[path = "qa_webdriver_native.rs"]
pub(crate) mod native;
