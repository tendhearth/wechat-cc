// Native Dev Shell (2027-01-02):
// 让已签名的 macOS Tendhearth CC.app 在开发机上与高频变动的前端画面 / /v1/* 路由解耦。
// 仅当 <stateDir>/desktop-dev-shell.json 显式 enabled=true 时生效;公开发行版用户机器
// 与 qa-webdriver 均不启用。
//
// 画面不靠「把窗口导到 http://127.0.0.1:4174」:正式包里那是外部源,Tauri 拒掉它的每一个命令
// (`not allowed by ACL`),画面出得来、点什么都没用。这里换的是**资源来源**:窗口始终是 app 自己的源
// (IPC、CSP、导航守卫一条都不放宽),文件改从 <repoRoot>/apps/desktop/src 读;dev server 只用来
// 判断「开发中」(它得报得出同一份源码、而且不是演示模式)和收重载信号。
//
// 用源码还是用包内画面只有 LIVE 一处说了算:启动时定一次,之后只由 watch 那条线程改,改完所有窗口一起重载
// —— 不会一个窗口半新半旧。新路由的放行也只在 LIVE 有值时生效。
use serde_json::Value;
use std::borrow::Cow;
use std::io::{BufRead, BufReader, Read, Write};
use std::net::{SocketAddr, TcpStream};
use std::path::{Component, Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Mutex;
use std::time::Duration;
use tauri::utils::assets::{AssetKey, AssetsIter, CspHash};
use tauri::{Assets, Runtime, Url};

pub const CONFIG_FILE: &str = "desktop-dev-shell.json";

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct DevShellConfig {
    pub url: Option<Url>,
    pub repo_root: Option<PathBuf>,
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
    Some(DevShellConfig {
        url,
        repo_root,
    })
}

pub fn active() -> Option<DevShellConfig> {
    let dir = crate::daemon_info::state_dir().ok()?;
    load_from(&dir)
}

/// 正在用的源码目录(canonicalize 过);None = 包内画面。
static LIVE: Mutex<Option<PathBuf>> = Mutex::new(None);

fn live() -> Option<PathBuf> {
    LIVE.lock().unwrap_or_else(|e| e.into_inner()).clone()
}

/// 源码里最新生成的名单(dev server 一见 routes.ts 改就重写它)里明写给桌面的路由才放行,逐字相等。
/// 不整片放行 /v1/*:operator 还够得着签发配对链接、批准请求这类桌面本来就不该直接调的。
/// 文件没有、坏了、正在写 ⇒ 不放行,回到编进包里的那份。
fn route_listed(source: &Path, method: &str, route: &str) -> bool {
    let Some(file) = source.parent()
        .and_then(|dir| std::fs::read_to_string(dir.join("src-tauri/generated/workbench-routes.json")).ok())
        .and_then(|text| serde_json::from_str::<Value>(&text).ok())
    else {
        return false;
    };
    let keys = |name: &str| file.get(name).and_then(Value::as_array).into_iter().flatten().filter_map(Value::as_str);
    let owner = keys("ownerWorkspace").filter_map(|k| k.split_once(' ')).any(|(_, path)| path == route);
    !owner && keys("tauri").filter_map(|k| k.split_once(' ')).any(|(m, path)| m == method && path == route)
}

pub fn workbench_route_allowed(method: &str, route: &str) -> bool {
    live().is_some_and(|source| route_listed(&source, method, route))
}

fn connect(port: u16, read_timeout: Duration) -> std::io::Result<TcpStream> {
    let stream = TcpStream::connect_timeout(&SocketAddr::from(([127, 0, 0, 1], port)), Duration::from_millis(300))?;
    stream.set_read_timeout(Some(read_timeout))?;
    Ok(stream)
}

fn request(stream: &mut TcpStream, port: u16, path: &str) -> std::io::Result<()> {
    stream.write_all(format!("GET {path} HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nConnection: close\r\n\r\n").as_bytes())
}

/// 那个端口上是不是「这份源码的、连真后台的」dev server。别的程序、别的 worktree、演示模式都不算。
fn serves(port: u16, source: &Path) -> bool {
    let answer = || -> Option<Value> {
        let mut stream = connect(port, Duration::from_millis(1000)).ok()?;
        request(&mut stream, port, "/__dev_shell").ok()?;
        // 读到对方关连接为止;没关、超时也照样用已经读到的。
        let mut raw = Vec::new();
        let _ = stream.take(16 * 1024).read_to_end(&mut raw);
        serde_json::from_str(String::from_utf8_lossy(&raw).split_once("\r\n\r\n")?.1.trim()).ok()
    };
    answer().is_some_and(|a| {
        a.get("mode").and_then(Value::as_str) == Some("live")
            && a.get("src").and_then(Value::as_str).is_some_and(|src| Path::new(src) == source)
    })
}

/// 此刻该读的源码目录:开关开着、目录里真有 index.html、对应的 dev server 在跑。否则 None = 用包内画面。
fn live_source(cfg: &DevShellConfig) -> Option<PathBuf> {
    let dir = cfg.repo_root.as_ref()?.join("apps/desktop/src").canonicalize().ok()?;
    (dir.join("index.html").is_file() && serves(cfg.url.as_ref()?.port()?, &dir)).then_some(dir)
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

/// 包内画面外面套一层:`source` 有值就从那个源码目录读,没有就原样用包内的。
struct DevAssets<R: Runtime> {
    inner: Option<Box<dyn Assets<R>>>,
    source: Box<dyn Fn() -> Option<PathBuf> + Send + Sync>,
}

impl<R: Runtime> Assets<R> for DevAssets<R> {
    fn setup(&self, app: &tauri::App<R>) {
        if let Some(inner) = &self.inner {
            inner.setup(app);
        }
    }

    fn get(&self, key: &AssetKey) -> Option<Cow<'_, [u8]>> {
        match (self.source)() {
            // 源码里没有的就是没有,不拿包内旧的顶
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

/// 换上了返回 true。
fn refresh() -> bool {
    let now = active().as_ref().and_then(live_source);
    let mut live = LIVE.lock().unwrap_or_else(|e| e.into_inner());
    let changed = *live != now;
    *live = now;
    changed
}

/// 资源来源这次启动换上了没有。watch 只看它,不再自己看一次开关:两次之间开关变了会一个装了一个没装。
static INSTALLED: AtomicBool = AtomicBool::new(false);

/// 启动时开关开着才换资源来源;没开的机器(所有公开发行版)这一层不存在,LIVE 也永远是 None。
pub fn install<R: Runtime>(context: &mut tauri::Context<R>) {
    if active().is_none() {
        return;
    }
    refresh();
    let embedded = context.set_assets(Box::new(DevAssets { inner: None, source: Box::new(|| None) }));
    context.set_assets(Box::new(DevAssets { inner: Some(embedded), source: Box::new(live) }));
    INSTALLED.store(true, Ordering::SeqCst);
}

/// 听 dev server 的重载信号(`/__dev_reload`,SSE),每来一个叫一次 `reload`,它回 false 就不听了。连接断了、
/// 或 30 秒没动静也返回,让外面重新看一眼开关和服务还在不在。
fn follow_reloads(port: u16, mut reload: impl FnMut() -> bool) -> std::io::Result<()> {
    let mut stream = connect(port, Duration::from_secs(30))?;
    request(&mut stream, port, "/__dev_reload")?;
    for line in BufReader::new(stream).lines() {
        if line?.trim_end() == "event: reload" && !reload() {
            break;
        }
    }
    Ok(())
}

/// 资源来源换上了才起这条后台线程:源码一改重载主窗口;dev server 起来或停掉就换来源、所有窗口一起重载。
pub fn watch<R: Runtime>(app: tauri::AppHandle<R>) {
    use tauri::Manager;
    if !INSTALLED.load(Ordering::SeqCst) {
        return;
    }
    // 来源换了 ⇒ 所有窗口一起重载,返回 true。
    let switched = move |app: &tauri::AppHandle<R>| {
        let changed = refresh();
        if changed {
            for window in app.webview_windows().values() {
                let _ = window.reload();
            }
        }
        changed
    };
    std::thread::spawn(move || loop {
        let port = active().and_then(|cfg| cfg.url?.port());
        // 只跟认过的那个 dev server;没认出来就一秒看一次。
        if let (Some(port), Some(_)) = (port, live()) {
            let _ = follow_reloads(port, || {
                // 每次都重新认一遍:一直在改文件时连接不会闲下来,关掉开关也得马上生效。
                if switched(&app) {
                    return false;
                }
                if let Some(main) = app.get_webview_window("main") {
                    let _ = main.reload();
                }
                true
            });
            std::thread::sleep(Duration::from_millis(100));
        } else {
            std::thread::sleep(Duration::from_millis(1000));
        }
        switched(&app);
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
    fn only_routes_listed_for_the_desktop_pass() {
        let (repo, src) = checkout("routes");
        let list = repo.join("apps/desktop/src-tauri/generated/workbench-routes.json");
        assert!(!route_listed(&src, "GET", "/v1/live-new"), "没有名单");
        std::fs::create_dir_all(list.parent().unwrap()).unwrap();
        std::fs::write(&list, "{\"tauri\":[\"GET /v1/live").unwrap();
        assert!(!route_listed(&src, "GET", "/v1/live-new"), "写到一半");
        std::fs::write(&list, r#"{"tauri":["GET /v1/live-new","GET /v1/notebook"],"ownerWorkspace":["GET /v1/notebook"]}"#).unwrap();
        assert!(route_listed(&src, "GET", "/v1/live-new"));
        for (method, route) in [
            ("POST", "/v1/live-new"), ("GET", "/v1/settings/link"), ("POST", "/v1/permissions/resolve"),
            ("GET", "/v1/notebook"), ("GET", "/v1/live-new#x"), ("GET", "/v1/%2e/live-new"), ("GET", "/v1/x/../live-new"),
        ] {
            assert!(!route_listed(&src, method, route), "{method} {route}");
        }
        let _ = std::fs::remove_dir_all(&repo);
    }

    #[test]
    fn nothing_is_live_until_installed() {
        assert!(live().is_none());
        assert!(!workbench_route_allowed("GET", "/v1/health"));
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

    /// 一次性的假服务:收一个请求,回 `body`,关掉。
    fn answer_once(body: String) -> (u16, std::thread::JoinHandle<String>) {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        let server = std::thread::spawn(move || {
            let (mut s, _) = listener.accept().unwrap();
            let mut buf = [0u8; 1024];
            let n = s.read(&mut buf).unwrap();
            s.write_all(body.as_bytes()).unwrap();
            String::from_utf8_lossy(&buf[..n]).into_owned()
        });
        (port, server)
    }

    #[test]
    fn only_a_live_dev_server_of_the_same_source_counts() {
        let (repo, src) = checkout("live-source");
        let (_, other) = checkout("live-source-other");
        let probe = |payload: String| {
            let (port, server) = answer_once(format!("HTTP/1.1 200 OK\r\ncontent-type: application/json\r\n\r\n{payload}"));
            let cfg = DevShellConfig { url: Url::parse(&format!("http://127.0.0.1:{port}")).ok(), repo_root: Some(repo.clone()) };
            let got = live_source(&cfg);
            assert!(server.join().unwrap().starts_with("GET /__dev_shell HTTP/1.1\r\n"));
            // 服务没了 ⇒ 回包内
            assert_eq!(live_source(&cfg), None);
            got
        };
        let says = |dir: &Path, mode: &str| serde_json::json!({ "src": dir.to_string_lossy(), "mode": mode }).to_string();
        assert_eq!(probe(says(&src, "live")), Some(src.clone()));
        assert_eq!(probe(says(&src, "mock")), None, "演示模式");
        assert_eq!(probe(says(&other, "live")), None, "别的 worktree");
        assert_eq!(probe("<h1>别的程序</h1>".into()), None);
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
    fn assets_follow_the_one_source_switch() {
        use std::sync::Arc;
        let (repo, src) = checkout("assets");
        let current = Arc::new(Mutex::new(None::<PathBuf>));
        let seen = current.clone();
        let assets = DevAssets::<tauri::Wry> { inner: Some(Box::new(Packed)), source: Box::new(move || seen.lock().unwrap().clone()) };
        let get = |k: &str| Assets::<tauri::Wry>::get(&assets, &AssetKey::from(k)).map(|b| String::from_utf8(b.into_owned()).unwrap());

        assert_eq!(get("index.html").as_deref(), Some("packed"));
        assert_eq!(get("modules/a.js"), None);
        *current.lock().unwrap() = Some(src);
        assert_eq!(get("index.html").as_deref(), Some("live"));
        assert_eq!(get("modules/a.js").as_deref(), Some("live-a"));
        assert_eq!(get("main.js"), None, "源码里没有的不拿包内旧的顶");
        *current.lock().unwrap() = None;
        assert_eq!(get("index.html").as_deref(), Some("packed"));
        let _ = std::fs::remove_dir_all(&repo);
    }

    #[test]
    fn follows_reload_events_until_the_server_goes_away() {
        let events = "HTTP/1.1 200 OK\r\ncontent-type: text/event-stream\r\n\r\n: connected\n\nevent: reload\ndata: 1\n\nevent: reload\ndata: 2\n\n";
        // 叫停(开关关了)⇒ 第一个之后就不再听
        for (keep, want) in [(true, 2), (false, 1)] {
            let (port, server) = answer_once(events.into());
            let mut reloads = 0;
            follow_reloads(port, || { reloads += 1; keep }).unwrap();
            assert_eq!(reloads, want);
            assert!(server.join().unwrap().starts_with("GET /__dev_reload HTTP/1.1\r\n"));
        }
    }
}
