// 找到正在跑的 daemon(架构终态 F5):状态目录 → `<stateDir>/internal-api-info.json` → baseUrl + operator 令牌。
//
// 以前 agent_converse / agent_speak / agent_transcribe / pet_permission_resolve / customer_review_api /
// workbench_api 六处各抄一遍这段;现在都从这里拿,错误串一字没改(桌面按原文显示,测试也按原文比)。
//
// internal-api-info.json 由 daemon 的 registerInternalApi(src/daemon/internal-api/lifecycle.ts)写:
// {baseUrl, tokenFilePath, operatorTokenFilePath}。状态目录先看 WECHAT_STATE_DIR，再看服务定义，
// 最后才用 ~/.claude/channels/wechat。
//
// 只读 operatorTokenFilePath,**绝不**退回 tokenFilePath:后者只登记成 trusted 档,拿它调 admin 路由必然 403,
// 退回去只会把「daemon 太老、还没写 operator 令牌」藏起来(详见 lib.rs agent_converse 上面的说明)。
// 令牌只留在 Rust 里,不经任何命令交给 webview。

use serde_json::Value;
use std::path::{Path, PathBuf};

pub struct DaemonInfo {
    pub base_url: String,
    pub operator_token: String,
}

// 只读紧跟在这个键后面的字符串，和终端 hook 共用测试样例。
fn plist_state_dir(xml: &str) -> Option<PathBuf> {
    for entry in xml.split("<key>").skip(1) {
        let Some((key, rest)) = entry.split_once("</key>") else { continue };
        if key.trim() != "WECHAT_STATE_DIR" { continue; }
        let (value, _) = rest.trim_start().strip_prefix("<string>")?.split_once("</string>")?;
        if !value.starts_with('/') || value.contains('<') || value.contains('\0') || value.contains('\u{fffd}') {
            return None;
        }
        let entities = ["lt;", "gt;", "quot;", "apos;", "amp;"];
        if value.split('&').skip(1).any(|s| !entities.iter().any(|e| s.starts_with(*e))) {
            return None;
        }
        return Some(PathBuf::from(value.replace("&lt;", "<").replace("&gt;", ">")
            .replace("&quot;", "\"").replace("&apos;", "'").replace("&amp;", "&")));
    }
    None
}

// 第二项记下目录是不是从服务定义读来的。只有这种情况，桌面才要替子进程补环境变量。
fn resolve_state_dir(
    explicit: Option<PathBuf>, home: Option<PathBuf>, plist: Option<PathBuf>,
) -> Option<(PathBuf, bool)> {
    if let Some(dir) = explicit { return Some((dir, false)); }
    let file = plist.or_else(|| {
        if !cfg!(target_os = "macos") { return None; }
        Some(home.as_ref()?.join("Library/LaunchAgents/com.wechat-cc.daemon.plist"))
    });
    if let Some(dir) = file.and_then(|p| std::fs::read_to_string(p).ok()).and_then(|xml| plist_state_dir(&xml)) {
        return Some((dir, true));
    }
    Some((home?.join(".claude").join("channels").join("wechat"), false))
}

fn resolved() -> Option<(PathBuf, bool)> {
    use std::env::var_os;
    resolve_state_dir(
        var_os("WECHAT_STATE_DIR").filter(|s| !s.is_empty()).map(PathBuf::from),
        var_os("HOME").or_else(|| var_os("USERPROFILE")).map(PathBuf::from),
        var_os("WECHAT_CC_SERVICE_PLIST").map(PathBuf::from),
    )
}

pub fn state_dir() -> Result<PathBuf, String> {
    resolved().map(|(dir, _)| dir).ok_or_else(|| "找不到主目录".to_string())
}

pub fn sidecar_state_dir() -> Option<PathBuf> {
    let (dir, from_service) = resolved()?;
    from_service.then_some(dir)
}

impl DaemonInfo {
    /// 按默认状态目录找。
    pub fn discover() -> Result<Self, String> {
        Self::read(&state_dir()?)
    }

    /// 按给定的状态目录找(工作台的 dev 隔离目录走这条)。
    pub fn read(state_dir: &Path) -> Result<Self, String> {
        let info_path = state_dir.join("internal-api-info.json");
        let info_raw = std::fs::read_to_string(&info_path)
            .map_err(|e| format!("read {}: {e}", info_path.display()))?;
        let info: Value = serde_json::from_str(&info_raw)
            .map_err(|e| format!("invalid JSON in {}: {e}", info_path.display()))?;
        let base_url = info
            .get("baseUrl")
            .and_then(Value::as_str)
            .ok_or_else(|| format!("missing baseUrl in {}", info_path.display()))?
            .to_owned();
        let operator_token_file_path = info
            .get("operatorTokenFilePath")
            .and_then(Value::as_str)
            .ok_or_else(|| "operator token unavailable — daemon too old".to_string())?;
        let operator_token = std::fs::read_to_string(operator_token_file_path)
            .map(|s| s.trim().to_string())
            .map_err(|e| format!("token read error: {e}"))?;
        Ok(Self { base_url, operator_token })
    }
}

#[cfg(test)]
mod tests {
    use super::DaemonInfo;

    fn scratch(name: &str) -> std::path::PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "cc-daemon-info-{name}-{}-{}",
            std::process::id(),
            std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_nanos()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn 和终端用同一组服务定义读目录() {
        let samples: Vec<(String, String, Option<String>)> = serde_json::from_str(
            include_str!("../../../../src/test-support/fixtures/service-plist.json"),
        ).unwrap();
        for (name, xml, expected) in samples {
            assert_eq!(super::plist_state_dir(&xml), expected.map(std::path::PathBuf::from), "{name}");
        }
    }

    #[test]
    fn 目录先看环境再看服务_只有服务给的目录才需要传给子进程() {
        let home = scratch("hand");
        let plist = home.join("service.plist");
        let resolve = |explicit| super::resolve_state_dir(explicit, Some(home.clone()), Some(plist.clone()));
        let default = home.join(".claude").join("channels").join("wechat");
        assert_eq!(resolve(None), Some((default.clone(), false)));
        std::fs::write(&plist, "<key>WECHAT_STATE_DIR</key><string>/tmp/手</string>").unwrap();
        assert_eq!(resolve(None), Some((std::path::PathBuf::from("/tmp/手"), true)));
        let explicit = home.join("另选");
        assert_eq!(resolve(Some(explicit.clone())), Some((explicit, false)));
        std::fs::write(&plist, [0xff_u8]).unwrap();
        assert_eq!(resolve(None), Some((default, false)));
        let _ = std::fs::remove_dir_all(home);
    }

    #[test]
    fn reads_base_url_and_the_trimmed_operator_token() {
        let dir = scratch("ok");
        let token = dir.join("operator-token");
        std::fs::write(&token, "secret\n").unwrap();
        std::fs::write(
            dir.join("internal-api-info.json"),
            serde_json::json!({ "baseUrl": "http://127.0.0.1:1", "tokenFilePath": "/nope", "operatorTokenFilePath": token }).to_string(),
        )
        .unwrap();
        let info = DaemonInfo::read(&dir).unwrap();
        assert_eq!(info.base_url, "http://127.0.0.1:1");
        assert_eq!(info.operator_token, "secret");
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn keeps_the_former_error_strings() {
        let dir = scratch("errors");
        let info_path = dir.join("internal-api-info.json");
        let err = |dir: &std::path::Path| DaemonInfo::read(dir).err().unwrap();
        assert!(err(&dir).starts_with(&format!("read {}:", info_path.display())));
        std::fs::write(&info_path, "{").unwrap();
        assert!(err(&dir).starts_with(&format!("invalid JSON in {}:", info_path.display())));
        std::fs::write(&info_path, "{}").unwrap();
        assert_eq!(err(&dir), format!("missing baseUrl in {}", info_path.display()));
        // 只有 tokenFilePath:不退回去用它
        std::fs::write(&info_path, r#"{"baseUrl":"http://x","tokenFilePath":"/etc/hosts"}"#).unwrap();
        assert_eq!(err(&dir), "operator token unavailable — daemon too old");
        std::fs::write(&info_path, r#"{"baseUrl":"http://x","operatorTokenFilePath":"/definitely/missing"}"#).unwrap();
        assert!(err(&dir).starts_with("token read error: "));
        let _ = std::fs::remove_dir_all(dir);
    }
}
