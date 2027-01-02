//! 网页点选(2027-01-02):单独一个窗口打开主人本机正在开发的网页;主人点一处,把「点了哪个元素 + 这一屏的截图」
//! 交给主窗口,放进会话的输入框。发不发、说什么由主人在主窗口里定。
//!
//! 网页里的脚本不可信:
//!  - 这个窗口不在任何 capability 里,本机网页又是外部源 ⇒ 它调不了 app 的任何命令(Tauri 的规矩,`web_pick_tests` 之外
//!    还有真窗口那一遍验);只许停在本机网页上,去不了 app 自己的页面。
//!  - 它交回来的字只当字看:去掉控制字符、截短。地址问窗口,不问网页。
//! 只有 macOS 有(截图要网页视图自己画)。
#![cfg_attr(not(target_os = "macos"), allow(dead_code))]

use base64::{engine::general_purpose::STANDARD, Engine};
use serde::{Deserialize, Serialize};
use std::sync::Mutex;
use std::time::Duration;
use tauri::{AppHandle, Manager, Url, WebviewUrl, WebviewWindow, WebviewWindowBuilder};

pub(crate) const LABEL: &str = "web-pick";
const SCRIPT: &str = include_str!("web_pick.js");

/// 本机网页的地址。没写协议就补 http。
pub(crate) fn page_url(raw: &str) -> Option<Url> {
    let raw = raw.trim();
    let url = Url::parse(raw).ok().filter(|u| matches!(u.scheme(), "http" | "https"))
        .or_else(|| if raw.contains("://") { None } else { Url::parse(&format!("http://{raw}")).ok() })?;
    local_page(&url).then_some(url)
}
fn local_page(url: &Url) -> bool {
    matches!(url.scheme(), "http" | "https") && matches!(url.host_str(), Some("localhost" | "127.0.0.1")) && url.username().is_empty() && url.password().is_none()
}
/// 这个窗口能停在哪:本机网页;网页自己的空白框和 blob。
pub(crate) fn may_visit(url: &Url) -> bool { local_page(url) || matches!(url.scheme(), "about" | "blob") }

/// 网页说的:点了什么。
#[derive(Clone, Debug, Default, Deserialize, PartialEq, Serialize)]
#[serde(default)]
pub(crate) struct Pick { pub selector: String, pub text: String, pub title: String, pub source: String, pub component: String }

#[derive(Debug, Default, Deserialize)]
#[serde(default)]
struct Said { off: bool, pick: Option<Pick> }

#[derive(Debug, Default, Serialize)]
pub(crate) struct Reply {
    pub open: bool,
    /// 主人在网页里按了 Esc:不点了。
    pub off: bool,
    pub url: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub pick: Option<Pick>,
    /// JPEG;没拍成就没有。
    #[serde(skip_serializing_if = "Option::is_none")]
    pub image: Option<String>,
}

fn line(text: &str, max: usize) -> String {
    let flat: String = text.chars().map(|c| if c.is_control() || matches!(c, '\u{2028}' | '\u{2029}' | '\u{202a}'..='\u{202e}' | '\u{2066}'..='\u{2069}') { ' ' } else { c }).collect();
    flat.split_whitespace().collect::<Vec<_>>().join(" ").chars().take(max).collect()
}
/// 网页交回来的那一份(脚本回的是 JSON 字符串,网页视图再包一层)。读不懂 ⇒ 什么都没点。
fn heard(raw: &str) -> Said {
    let text = serde_json::from_str::<String>(raw).unwrap_or_else(|_| raw.to_string());
    if text.len() > 16 * 1024 { return Said::default(); }
    let mut said: Said = serde_json::from_str(&text).unwrap_or_default();
    said.pick = said.pick.map(|p| Pick { selector: line(&p.selector, 400), text: line(&p.text, 120), title: line(&p.title, 80), source: line(&p.source, 300), component: line(&p.component, 80) })
        .filter(|p| !p.selector.is_empty());
    said
}

pub(crate) async fn open(app: &AppHandle, raw: &str) -> Result<(), String> {
    if !cfg!(target_os = "macos") { return Err("web_pick_unsupported".into()); }
    let url = page_url(raw).ok_or("web_pick_local_only")?;
    if let Some(window) = app.get_webview_window(LABEL) {
        window.navigate(url).map_err(|e| format!("open page: {e}"))?;
        let _ = window.unminimize();
        return window.show().and_then(|_| window.set_focus()).map_err(|e| format!("show page: {e}"));
    }
    WebviewWindowBuilder::new(app, LABEL, WebviewUrl::External(url))
        .title("点选网页")
        .inner_size(1200.0, 820.0)
        .initialization_script(SCRIPT)
        .on_navigation(may_visit)
        .build().map(|_| ()).map_err(|e| format!("open page: {e}"))
}

async fn ask(window: &WebviewWindow, armed: bool) -> Said {
    let (tx, rx) = tokio::sync::oneshot::channel();
    let tx = Mutex::new(Some(tx));
    let sent = window.eval_with_callback(format!("window.__ccPick ? window.__ccPick.poll({armed}) : '{{}}'"), move |raw| {
        if let Some(tx) = tx.lock().ok().and_then(|mut t| t.take()) { let _ = tx.send(raw); }
    });
    if sent.is_err() { return Said::default(); }
    // 页面正在换、卡住了都不会回话
    tokio::time::timeout(Duration::from_secs(2), rx).await.ok().and_then(|r| r.ok()).map(|raw| heard(&raw)).unwrap_or_default()
}

pub(crate) async fn poll(app: &AppHandle, armed: bool) -> Reply {
    let Some(window) = app.get_webview_window(LABEL) else { return Reply::default() };
    let said = ask(&window, armed).await;
    let url = window.url().ok().filter(local_page).map(|u| line(u.as_str(), 300)).unwrap_or_default();
    let image = if armed && said.pick.is_some() { snapshot(&window).await.map(|bytes| STANDARD.encode(bytes)) } else { None };
    Reply { open: true, off: said.off, url, pick: said.pick.filter(|_| armed), image }
}

#[cfg(target_os = "macos")]
async fn snapshot(window: &WebviewWindow) -> Option<Vec<u8>> {
    use std::ffi::c_void;
    type Sender = tokio::sync::oneshot::Sender<Vec<u8>>;
    extern "C" { fn cc_web_snapshot(view: *mut c_void, context: *mut c_void, done: extern "C" fn(*mut c_void, *const u8, usize)); }
    extern "C" fn done(context: *mut c_void, bytes: *const u8, length: usize) {
        // SAFETY: context 是下面 into_raw 的那一个,原生那边保证只回一次。
        let tx = unsafe { Box::from_raw(context as *mut Sender) };
        let data = if bytes.is_null() || length == 0 { Vec::new() } else { unsafe { std::slice::from_raw_parts(bytes, length) }.to_vec() };
        let _ = tx.send(data);
    }
    let (tx, rx) = tokio::sync::oneshot::channel::<Vec<u8>>();
    window.with_webview(move |view| unsafe { cc_web_snapshot(view.inner(), Box::into_raw(Box::new(tx)) as *mut c_void, done) }).ok()?;
    tokio::time::timeout(Duration::from_secs(5), rx).await.ok()?.ok().filter(|b| !b.is_empty())
}
#[cfg(not(target_os = "macos"))]
async fn snapshot(_window: &WebviewWindow) -> Option<Vec<u8>> { None }

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_pages_on_this_computer() {
        for ok in ["localhost:5173", "http://localhost:5173/a?b#c", "https://127.0.0.1:3000", " 127.0.0.1:8080/x "] { assert!(page_url(ok).is_some(), "{ok}"); }
        assert_eq!(page_url("localhost:5173").unwrap().as_str(), "http://localhost:5173/");
        for no in ["", "https://example.com", "localhost.evil.example:80", "http://u:p@localhost/", "file:///etc/passwd", "javascript:alert(1)", "tauri://localhost/index.html", "http://tauri.localhost/"] { assert!(page_url(no).is_none(), "{no}"); }
    }
    #[test]
    fn the_window_never_leaves_for_the_app_itself() {
        for (url, ok) in [("http://localhost:5173/x", true), ("about:blank", true), ("blob:http://localhost:5173/1", true), ("tauri://localhost/index.html", false), ("http://tauri.localhost/", false), ("cc-preview://localhost/a/index.html", false), ("https://example.com/", false)] {
            assert_eq!(may_visit(&Url::parse(url).unwrap()), ok, "{url}");
        }
    }
    #[test]
    fn what_the_page_says_is_only_text() {
        let raw = serde_json::to_string(&serde_json::json!({ "off": false, "pick": { "selector": "a\n\nb", "text": "x\u{202e}y\u{0}", "title": "t".repeat(500), "more": 1 } }).to_string()).unwrap();
        let pick = heard(&raw).pick.unwrap();
        assert_eq!((pick.selector.as_str(), pick.text.as_str(), pick.title.len()), ("a b", "x y", 80));
        for bad in ["null", "", "\"{}\"", "\"nope\"", "{\"pick\":{\"selector\":\"\"}}", "{\"pick\":3}"] { assert!(heard(bad).pick.is_none(), "{bad}"); }
        assert!(heard("{\"off\":true}").off);
    }
}
