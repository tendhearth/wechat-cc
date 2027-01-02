// Native Dev Shell (2027-01-02):
// 让已签名的 macOS Tendhearth CC.app 在开发机上与高频变动的前端画面 / /v1/* 路由解耦。
// 仅当 <stateDir>/desktop-dev-shell.json 显式 enabled=true 时生效;公开发行版用户机器
// 与 qa-webdriver 均不启用。
use serde_json::Value;
use std::net::{SocketAddr, TcpStream};
use std::path::{Path, PathBuf};
use std::time::Duration;
use tauri::Url;

pub const CONFIG_FILE: &str = "desktop-dev-shell.json";

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct DevShellConfig {
    pub url: Option<Url>,
    pub repo_root: Option<PathBuf>,
    pub passthrough_routes: bool,
}

/// 严格只接受本机回环 HTTP 开发服务(必须显式带端口,拒绝外网 / file: / data: / 带账号)。
pub fn parse_loopback_dev_url(raw: &str) -> Option<Url> {
    let parsed = Url::parse(raw.trim()).ok()?;
    if parsed.scheme() != "http" {
        return None;
    }
    if !parsed.username().is_empty() || parsed.password().is_some() {
        return None;
    }
    if !matches!(parsed.host_str(), Some("127.0.0.1" | "localhost")) {
        return None;
    }
    parsed.port()?;
    Some(parsed)
}

pub fn load_from(state_dir: &Path) -> Option<DevShellConfig> {
    if cfg!(feature = "qa-webdriver") {
        return None;
    }
    let text = std::fs::read_to_string(state_dir.join(CONFIG_FILE)).ok()?;
    let json: Value = serde_json::from_str(&text).ok()?;
    if json.get("enabled").and_then(Value::as_bool) != Some(true) {
        return None;
    }
    let url = json
        .get("url")
        .and_then(Value::as_str)
        .and_then(parse_loopback_dev_url);
    let repo_root = json
        .get("repoRoot")
        .and_then(Value::as_str)
        .map(PathBuf::from)
        .filter(|p| p.is_absolute() && p.is_dir());
    let passthrough_routes = json
        .get("passthroughRoutes")
        .and_then(Value::as_bool)
        .unwrap_or(true);
    Some(DevShellConfig {
        url,
        repo_root,
        passthrough_routes,
    })
}

pub fn active() -> Option<DevShellConfig> {
    let dir = crate::daemon_info::state_dir().ok()?;
    load_from(&dir)
}

/// 开发壳启用时的路由判定:
/// 1) 只收 GET/POST 且路径以 /v1/ 开头,严禁 ..、反斜杠、空白与控制字符;
/// 2) 若源码目录里能读到最新 workbench-routes.json,排除 ownerWorkspace(走它自己的通道),命中最新 tauri 名单直接放行;
/// 3) 开了 passthrough_routes(默认开)时,其余 /v1/* 交给本机 daemon 的 token-registry 做唯一鉴权。
pub fn workbench_route_allowed_in(cfg: &DevShellConfig, method: &str, route: &str) -> bool {
    if method != "GET" && method != "POST" {
        return false;
    }
    if !route.starts_with("/v1/")
        || route.contains("..")
        || route.contains('\\')
        || route.bytes().any(|b| b <= 0x20 || b == 0x7f)
    {
        return false;
    }
    if let Some(root) = &cfg.repo_root {
        let live_path = root.join("apps/desktop/src-tauri/generated/workbench-routes.json");
        if let Ok(text) = std::fs::read_to_string(live_path) {
            if let Ok(file) = serde_json::from_str::<Value>(&text) {
                let is_owner = file
                    .get("ownerWorkspace")
                    .and_then(Value::as_array)
                    .is_some_and(|arr| {
                        arr.iter()
                            .filter_map(Value::as_str)
                            .filter_map(|k| k.split_once(' ').map(|(_, p)| p))
                            .any(|p| p == route)
                    });
                if is_owner {
                    return false;
                }
                let in_tauri = file
                    .get("tauri")
                    .and_then(Value::as_array)
                    .is_some_and(|arr| {
                        let key = format!("{method} {route}");
                        arr.iter().filter_map(Value::as_str).any(|k| k == key)
                    });
                if in_tauri {
                    return true;
                }
            }
        }
    }
    cfg.passthrough_routes
}

pub fn workbench_route_allowed(method: &str, route: &str) -> bool {
    active().is_some_and(|cfg| workbench_route_allowed_in(&cfg, method, route))
}

fn port_reachable(port: u16) -> bool {
    let addr = SocketAddr::from(([127, 0, 0, 1], port));
    TcpStream::connect_timeout(&addr, Duration::from_millis(150)).is_ok()
}

/// 仅当本机开发服务确实在监听时返回 dev URL;未启动时返回 None,主窗口无缝回退到包内画面。
pub fn reachable_dev_url() -> Option<Url> {
    let url = active()?.url?;
    let port = url.port()?;
    port_reachable(port).then_some(url)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::net::TcpListener;

    fn temp_dir(tag: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("cc-dev-shell-{tag}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn rejects_non_loopback_and_malformed_urls() {
        for bad in [
            "https://evil.example:4174/",
            "http://evil.example:4174/",
            "https://127.0.0.1:4174/",
            "http://127.0.0.1/",
            "http://user@127.0.0.1:4174/",
            "file:///etc/passwd",
            "javascript:alert(1)",
            "",
        ] {
            assert!(parse_loopback_dev_url(bad).is_none(), "should reject {bad}");
        }
        assert_eq!(
            parse_loopback_dev_url("http://127.0.0.1:4174").unwrap().as_str(),
            "http://127.0.0.1:4174/"
        );
        assert_eq!(
            parse_loopback_dev_url("http://localhost:4174/index.html").unwrap().as_str(),
            "http://localhost:4174/index.html"
        );
    }

    #[test]
    fn disabled_or_missing_config_returns_none() {
        let dir = temp_dir("disabled");
        assert!(load_from(&dir).is_none());
        std::fs::write(dir.join(CONFIG_FILE), r#"{"enabled":false,"url":"http://127.0.0.1:4174"}"#).unwrap();
        assert!(load_from(&dir).is_none());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn loads_valid_config_and_enforces_route_boundaries() {
        let dir = temp_dir("routes");
        let repo = dir.join("repo");
        std::fs::create_dir_all(repo.join("apps/desktop/src-tauri/generated")).unwrap();
        std::fs::write(
            repo.join("apps/desktop/src-tauri/generated/workbench-routes.json"),
            r#"{"tauri":["GET /v1/live-new"],"ownerWorkspace":["GET /v1/notebook"]}"#,
        ).unwrap();
        std::fs::write(
            dir.join(CONFIG_FILE),
            serde_json::json!({
                "enabled": true,
                "url": "http://127.0.0.1:4174",
                "repoRoot": repo.to_string_lossy(),
                "passthroughRoutes": true
            }).to_string(),
        ).unwrap();

        let cfg = load_from(&dir).expect("should load");
        assert!(workbench_route_allowed_in(&cfg, "GET", "/v1/live-new"));
        assert!(workbench_route_allowed_in(&cfg, "POST", "/v1/brand-new-route"));
        assert!(!workbench_route_allowed_in(&cfg, "GET", "/v1/notebook"));
        assert!(!workbench_route_allowed_in(&cfg, "DELETE", "/v1/brand-new-route"));
        assert!(!workbench_route_allowed_in(&cfg, "GET", "/v1/../secret"));
        assert!(!workbench_route_allowed_in(&cfg, "GET", "/m/api/chat"));

        let strict_cfg = DevShellConfig { passthrough_routes: false, ..cfg };
        assert!(workbench_route_allowed_in(&strict_cfg, "GET", "/v1/live-new"));
        assert!(!workbench_route_allowed_in(&strict_cfg, "POST", "/v1/brand-new-route"));

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn port_reachability_detects_live_listener_and_falls_back_when_closed() {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        assert!(port_reachable(port));
        drop(listener);
        assert!(!port_reachable(port));
    }
}
