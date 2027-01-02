// Native Dev Shell (2027-01-02):
// 让已签名的 macOS Tendhearth CC.app 在开发机上与高频变动的前端画面 / /v1/* 路由解耦。
// 仅当 <stateDir>/desktop-dev-shell.json 显式 enabled=true 时生效;公开发行版用户机器
// 与 qa-webdriver 均不启用。
//
// 画面不靠「把窗口导到 http://127.0.0.1:4174」:正式包里那是外部源,Tauri 拒掉它的每一个命令
// (`not allowed by ACL`),画面出得来、点什么都没用。这里换的是**资源来源**:窗口始终是 app 自己的源
// (IPC、CSP、导航守卫一条都不放宽),文件改从 <repoRoot>/apps/desktop/src 读;dev server 只用来
// 判断「开发中」和收重载信号。
use serde_json::Value;
use std::borrow::Cow;
use std::io::{BufRead, BufReader, Write};
use std::net::{SocketAddr, TcpStream};
use std::path::{Component, Path, PathBuf};
use std::sync::Mutex;
use std::time::Duration;
use tauri::utils::assets::{AssetKey, AssetsIter, CspHash};
use tauri::{Assets, Runtime, Url};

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

/// 此刻该读的源码目录:开关开着、本机开发服务在监听、目录里真有 index.html。否则 None = 用包内画面。
fn live_source(cfg: &DevShellConfig) -> Option<PathBuf> {
    if !port_reachable(cfg.url.as_ref()?.port()?) {
        return None;
    }
    let dir = cfg.repo_root.as_ref()?.join("apps/desktop/src").canonicalize().ok()?;
    dir.join("index.html").is_file().then_some(dir)
}

/// 只读 `dir` 里面的普通文件:`..`、绝对路径、指到外面的符号链接一律当没有。`dir` 要先 canonicalize。
fn read_within(dir: &Path, key: &str) -> Option<Vec<u8>> {
    let rel = Path::new(key.trim_start_matches('/'));
    if !rel.components().all(|c| matches!(c, Component::Normal(_))) {
        return None;
    }
    let file = dir.join(rel).canonicalize().ok()?;
    if !file.starts_with(dir) || !file.is_file() {
        return None;
    }
    std::fs::read(file).ok()
}

/// 包内画面外面套一层:开发服务在跑时从源码目录读,没跑就原样用包内的。
/// 每次打开页面(.html)重新判断一次,页面里的脚本和样式跟着那一页走,不会一半新一半旧。
struct DevAssets<R: Runtime> {
    inner: Option<Box<dyn Assets<R>>>,
    source: Box<dyn Fn() -> Option<PathBuf> + Send + Sync>,
    live: Mutex<Option<PathBuf>>,
}

impl<R: Runtime> DevAssets<R> {
    fn new(inner: Option<Box<dyn Assets<R>>>, source: impl Fn() -> Option<PathBuf> + Send + Sync + 'static) -> Self {
        Self { inner, source: Box::new(source), live: Mutex::new(None) }
    }
}

impl<R: Runtime> Assets<R> for DevAssets<R> {
    fn setup(&self, app: &tauri::App<R>) {
        if let Some(inner) = &self.inner {
            inner.setup(app);
        }
    }

    fn get(&self, key: &AssetKey) -> Option<Cow<'_, [u8]>> {
        let live = {
            let mut live = self.live.lock().unwrap_or_else(|e| e.into_inner());
            if key.as_ref().ends_with(".html") {
                *live = (self.source)();
            }
            live.clone()
        };
        match live {
            Some(dir) => read_within(&dir, key.as_ref()).map(Cow::Owned),
            None => self.inner.as_ref()?.get(key),
        }
    }

    fn iter(&self) -> Box<AssetsIter<'_>> {
        match &self.inner {
            Some(inner) => inner.iter(),
            None => Box::new(std::iter::empty()),
        }
    }

    fn csp_hashes(&self, html_path: &AssetKey) -> Box<dyn Iterator<Item = CspHash<'_>> + '_> {
        match &self.inner {
            Some(inner) => inner.csp_hashes(html_path),
            None => Box::new(std::iter::empty()),
        }
    }
}

/// 启动时开关开着才换资源来源;没开的机器(所有公开发行版)这一层根本不存在。
pub fn install<R: Runtime>(context: &mut tauri::Context<R>) {
    if active().is_none() {
        return;
    }
    let embedded = context.set_assets(Box::new(DevAssets::new(None, || None)));
    context.set_assets(Box::new(DevAssets::new(Some(embedded), || live_source(&active()?))));
}

/// 听 dev server 的重载信号(`/__dev_reload`,SSE),每来一个叫一次 `reload`,连接断了才返回。
fn follow_reloads(port: u16, mut reload: impl FnMut()) -> std::io::Result<()> {
    let addr = SocketAddr::from(([127, 0, 0, 1], port));
    let mut stream = TcpStream::connect_timeout(&addr, Duration::from_millis(500))?;
    stream.write_all(format!("GET /__dev_reload HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nAccept: text/event-stream\r\n\r\n").as_bytes())?;
    for line in BufReader::new(stream).lines() {
        if line?.trim_end() == "event: reload" {
            reload();
        }
    }
    Ok(())
}

/// 开关开着时起一条后台线程:源码一改就重载主窗口;dev server 起来或停掉时也重载一次,画面自己换过去。
pub fn watch<R: Runtime>(app: tauri::AppHandle<R>) {
    use tauri::Manager;
    if active().is_none() {
        return;
    }
    let reload = move || {
        if let Some(main) = app.get_webview_window("main") {
            let _ = main.reload();
        }
    };
    std::thread::spawn(move || {
        let up = || active().as_ref().and_then(live_source).is_some();
        let mut was_up = up();
        loop {
            let port = active().and_then(|cfg| cfg.url?.port());
            let dropped = port.is_some_and(|port| follow_reloads(port, &reload).is_ok());
            // 连上过又断(空闲超时)⇒ 马上重连,免得漏掉这一刻的改动;连不上 ⇒ 一秒一次。
            std::thread::sleep(Duration::from_millis(if dropped { 100 } else { 1000 }));
            let now_up = up();
            if now_up != was_up {
                was_up = now_up;
                reload();
            }
        }
    });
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

    struct Packed;
    impl Assets<tauri::Wry> for Packed {
        fn get(&self, key: &AssetKey) -> Option<Cow<'_, [u8]>> {
            matches!(key.as_ref(), "/index.html" | "/main.js").then(|| Cow::Borrowed(b"packed".as_slice()))
        }
        fn iter(&self) -> Box<AssetsIter<'_>> { Box::new(std::iter::empty()) }
        fn csp_hashes(&self, _: &AssetKey) -> Box<dyn Iterator<Item = CspHash<'_>> + '_> { Box::new(std::iter::empty()) }
    }

    fn checkout(tag: &str) -> (PathBuf, PathBuf) {
        let repo = temp_dir(tag);
        let src = repo.join("apps/desktop/src");
        std::fs::create_dir_all(src.join("modules")).unwrap();
        std::fs::write(src.join("index.html"), "live").unwrap();
        std::fs::write(src.join("modules/a.js"), "live-a").unwrap();
        std::fs::write(repo.join("secret.txt"), "secret").unwrap();
        (repo, src.canonicalize().unwrap())
    }

    #[test]
    fn live_source_needs_a_listening_dev_server() {
        let (repo, src) = checkout("live-source");
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let url = Url::parse(&format!("http://127.0.0.1:{}", listener.local_addr().unwrap().port())).unwrap();
        let cfg = DevShellConfig { url: Some(url), repo_root: Some(repo.clone()), passthrough_routes: true };
        assert_eq!(live_source(&cfg), Some(src));
        drop(listener);
        assert_eq!(live_source(&cfg), None);
        let _ = std::fs::remove_dir_all(&repo);
    }

    #[test]
    fn reads_only_inside_the_source_dir() {
        let (repo, src) = checkout("within");
        assert_eq!(read_within(&src, "/modules/a.js").unwrap(), b"live-a");
        for bad in ["/../../../secret.txt", "/modules/../../../../secret.txt", "/missing.js", "/modules", "/"] {
            assert!(read_within(&src, bad).is_none(), "{bad}");
        }
        #[cfg(unix)]
        {
            std::os::unix::fs::symlink(repo.join("secret.txt"), src.join("link.txt")).unwrap();
            assert!(read_within(&src, "/link.txt").is_none());
        }
        let _ = std::fs::remove_dir_all(&repo);
    }

    #[test]
    fn a_page_and_its_scripts_come_from_the_same_place() {
        use std::sync::atomic::{AtomicBool, Ordering};
        use std::sync::Arc;
        let (repo, src) = checkout("assets");
        let on = Arc::new(AtomicBool::new(false));
        let (flag, dir) = (on.clone(), src.clone());
        let assets = DevAssets::<tauri::Wry>::new(Some(Box::new(Packed)), move || flag.load(Ordering::SeqCst).then(|| dir.clone()));
        let get = |k: &str| Assets::<tauri::Wry>::get(&assets, &AssetKey::from(k)).map(|b| String::from_utf8(b.into_owned()).unwrap());

        assert_eq!(get("index.html").as_deref(), Some("packed"));
        on.store(true, Ordering::SeqCst);
        // 这一页还是包内的,它的脚本也得是包内的
        assert_eq!(get("main.js").as_deref(), Some("packed"));
        assert_eq!(get("index.html").as_deref(), Some("live"));
        assert_eq!(get("modules/a.js").as_deref(), Some("live-a"));
        // 源码里没有的不拿包内旧的顶
        assert_eq!(get("main.js"), None);
        on.store(false, Ordering::SeqCst);
        assert_eq!(get("modules/a.js").as_deref(), Some("live-a"));
        assert_eq!(get("index.html").as_deref(), Some("packed"));
        let _ = std::fs::remove_dir_all(&repo);
    }

    #[test]
    fn follows_reload_events_until_the_server_goes_away() {
        use std::io::Read;
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        let server = std::thread::spawn(move || {
            let (mut s, _) = listener.accept().unwrap();
            let mut buf = [0u8; 512];
            let n = s.read(&mut buf).unwrap();
            s.write_all(b"HTTP/1.1 200 OK\r\ncontent-type: text/event-stream\r\n\r\n: connected\n\nevent: reload\ndata: 1\n\nevent: reload\ndata: 2\n\n").unwrap();
            String::from_utf8_lossy(&buf[..n]).into_owned()
        });
        let mut reloads = 0;
        follow_reloads(port, || reloads += 1).unwrap();
        assert_eq!(reloads, 2);
        assert!(server.join().unwrap().starts_with("GET /__dev_reload HTTP/1.1\r\n"));
    }
}
