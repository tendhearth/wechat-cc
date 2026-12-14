//! 屏幕顶上的小岛:开关、窗口、和页面之间的那几样(设计稿 docs/superpowers/specs/2026-12-14-island-design.md §5)。
//!
//! 原生的那一小块在 `island_native.m`(建一个不激活的面板、把网页搬进去、读屏幕、报鼠标和最前面的 app),位置怎么算在
//! `island_geometry.rs`。这里管三件事:这台电脑上开没开(`<app 数据目录>/ui/island-v1.json`,默认关)、窗口的开和关、
//! 把原生那边报上来的东西变成页面听的事件。只在 macOS 上有;别的系统上开关报「没有」,别的都不做。
//!
//! 页面和这里之间(`apps/desktop/src/island/island-host.js` 是另一头):
//!   命令 `island_layout` → `{ notch_width, bar_height, inside, frontmost }`
//!   命令 `island_set_size { width, height }`(头一次调才把窗口显示出来:页面排好了再露面)
//!   命令 `island_quota` → `{ critical: [家的 id…] }`(在 `island_quota.rs`:这台电脑上哪几家的额度快用完了)
//!   事件 `island://pointer { inside, x?, y? }`、`island://frontmost { bundle_id }`、`island://layout { notch_width, bar_height }`

// 别的系统上只有开关那一小截用得着;其余留着是为了测试在哪个系统上都跑。
#![cfg_attr(not(target_os = "macos"), allow(dead_code))]

use crate::island_geometry::{self as geometry, Rect};
use serde::{Deserialize, Serialize};
use std::path::{Path, PathBuf};
use tauri::{AppHandle, Manager};

pub(crate) const LABEL: &str = "island";
/// macOS 应用菜单里那个开关项的 id。
pub(crate) const MENU_ID: &str = "island-toggle";
const FILE_NAME: &str = "island-v1.json";
const MAX_BYTES: u64 = 4096;

/// 这台电脑自己的设置。不放后台:有没有刘海、要不要小岛是「这台电脑」的事。
#[derive(Clone, Copy, Debug, Default, PartialEq, Serialize, Deserialize)]
pub(crate) struct Settings {
    #[serde(default)]
    pub enabled: bool,
}

/// 给主窗口那个开关看的。
#[derive(Clone, Copy, Debug, PartialEq, Serialize)]
pub(crate) struct Status {
    pub supported: bool,
    pub enabled: bool,
}

/// 读不懂的一律当没开:文件坏了不该让小岛自己冒出来。
pub(crate) fn parse_settings(bytes: &[u8]) -> Settings {
    serde_json::from_slice(bytes).unwrap_or_default()
}

pub(crate) fn load_settings(path: &Path) -> Settings {
    use std::io::Read;
    let mut bytes = Vec::new();
    let Ok(file) = std::fs::File::open(path) else { return Settings::default(); };
    if file.take(MAX_BYTES + 1).read_to_end(&mut bytes).is_err() || bytes.len() as u64 > MAX_BYTES { return Settings::default(); }
    parse_settings(&bytes)
}

/// 先写到旁边再换上去:写到一半断了,原来那份还在。
pub(crate) fn save_settings(path: &Path, settings: &Settings) -> std::io::Result<()> {
    let parent = path.parent().ok_or_else(|| std::io::Error::new(std::io::ErrorKind::InvalidInput, "no island settings parent"))?;
    std::fs::create_dir_all(parent)?;
    let temporary = parent.join(format!(".{FILE_NAME}-{}.tmp", std::process::id()));
    let result = std::fs::write(&temporary, serde_json::to_vec(settings)?).and_then(|_| std::fs::rename(&temporary, path));
    if result.is_err() { let _ = std::fs::remove_file(&temporary); }
    result
}

fn settings_path(app: &AppHandle) -> Option<PathBuf> {
    app.path().app_data_dir().ok().map(|dir| dir.join("ui").join(FILE_NAME))
}

pub(crate) fn supported() -> bool { cfg!(target_os = "macos") }

pub(crate) fn status(app: &AppHandle) -> Status {
    let enabled = supported() && settings_path(app).is_some_and(|path| load_settings(&path).enabled);
    Status { supported: supported(), enabled }
}

/// 命令只认该调它的那个窗口:开关归主窗口,排版和大小归小岛自己。
pub(crate) fn only_from(caller: &str, owner: &str) -> Result<(), String> {
    if caller == owner { Ok(()) } else { Err(format!("this command belongs to the {owner} window")) }
}

/// 告诉页面的一次鼠标变化。在上面时带着它在窗口里的位置(页面的坐标),页面拿它给鼠标底下那一行加底色:
/// 小岛不是键盘窗口,网页自己的 :hover 不会动。
#[derive(Clone, Copy, Debug, PartialEq, Serialize)]
pub(crate) struct PointerEvent {
    pub inside: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub x: Option<i32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub y: Option<i32>,
}

/// 记着窗口在哪、鼠标上一次在哪,只在有变化时出一条事件。
#[derive(Clone, Copy, Debug, Default)]
pub(crate) struct Tracker {
    frame: Rect,
    at: Option<(i32, i32)>,
}

impl Tracker {
    pub(crate) fn set_frame(&mut self, frame: Rect) { self.frame = frame; }
    pub(crate) fn inside(&self) -> bool { self.at.is_some() }
    /// 鼠标到了 (x, y)(AppKit 全局坐标)。进出变了,或者在上面挪了地方,才有东西返回。
    pub(crate) fn pointer(&mut self, x: f64, y: f64) -> Option<PointerEvent> {
        let at = geometry::pointer_inside(&self.frame, x, y).map(|(x, y)| (x.round() as i32, y.round() as i32));
        if at == self.at { return None; }
        self.at = at;
        Some(PointerEvent { inside: at.is_some(), x: at.map(|p| p.0), y: at.map(|p| p.1) })
    }
}

#[derive(Clone, Debug, PartialEq, Serialize)]
pub(crate) struct LayoutReply {
    pub notch_width: f64,
    pub bar_height: f64,
    pub inside: bool,
    pub frontmost: Option<String>,
}

#[cfg(target_os = "macos")]
mod mac {
    use super::*;
    use crate::island_geometry::{Layout, ScreenMetrics, Size};
    use std::ffi::{c_char, c_void, CStr};
    use std::sync::{Mutex, MutexGuard, OnceLock};
    use tauri::{Emitter, WebviewUrl, WebviewWindow, WebviewWindowBuilder};

    extern "C" {
        fn cc_island_adopt(ns_window: *mut c_void) -> bool;
        fn cc_island_release();
        fn cc_island_screen(out: *mut ScreenMetrics) -> bool;
        fn cc_island_set_frame(x: f64, y: f64, width: f64, height: f64);
        fn cc_island_show();
        fn cc_island_frontmost(buffer: *mut c_char, capacity: usize) -> usize;
    }

    #[derive(Default)]
    struct Live {
        tracker: Tracker,
        metrics: ScreenMetrics,
        size: Option<Size>,
        shown: bool,
    }

    static APP: OnceLock<AppHandle> = OnceLock::new();

    // 这把锁只包着几行纯计算,绝不带着它调原生函数:原生那边会在同一条调用里回头报鼠标(cc_island_pointer),又要这把锁。
    fn live() -> MutexGuard<'static, Live> {
        static LIVE: OnceLock<Mutex<Live>> = OnceLock::new();
        LIVE.get_or_init(Default::default).lock().unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    fn screen() -> Option<ScreenMetrics> {
        let mut metrics = ScreenMetrics::default();
        unsafe { cc_island_screen(&mut metrics) }.then_some(metrics)
    }

    fn frontmost() -> Option<String> {
        let mut buffer = [0 as c_char; 256];
        let written = unsafe { cc_island_frontmost(buffer.as_mut_ptr(), buffer.len()) };
        if written == 0 { return None; }
        unsafe { CStr::from_ptr(buffer.as_ptr()) }.to_str().ok().map(str::to_owned)
    }

    fn emit<S: Serialize + Clone>(event: &str, payload: S) {
        if let Some(app) = APP.get() { let _ = app.emit_to(LABEL, event, payload); }
    }

    /// 记下新的屏幕和大小,算出窗口该在哪,再放过去。
    fn place(metrics: Option<ScreenMetrics>, size: Option<Size>, show: bool) -> Layout {
        let (frame, layout, first) = {
            let mut live = live();
            if let Some(metrics) = metrics { live.metrics = metrics; }
            let layout = geometry::layout(&live.metrics);
            let size = geometry::clamp_size(&live.metrics, size.or(live.size).unwrap_or_else(|| geometry::initial_size(&layout)));
            live.size = Some(size);
            let frame = geometry::frame(&live.metrics, size);
            live.tracker.set_frame(frame);
            let first = show && !live.shown;
            live.shown |= show;
            (frame, layout, first)
        };
        unsafe {
            cc_island_set_frame(frame.x, frame.y, frame.width, frame.height);
            if first { cc_island_show(); }
        }
        layout
    }

    #[no_mangle]
    extern "C" fn cc_island_pointer(x: f64, y: f64) -> bool {
        let (event, inside) = {
            let mut live = live();
            let event = live.tracker.pointer(x, y);
            (event, live.tracker.inside())
        };
        if let Some(event) = event { emit("island://pointer", event); }
        inside
    }

    #[no_mangle]
    extern "C" fn cc_island_frontmost_changed(bundle_id: *const c_char) {
        let bundle_id = if bundle_id.is_null() { None } else { unsafe { CStr::from_ptr(bundle_id) }.to_str().ok().map(str::to_owned) };
        emit("island://frontmost", serde_json::json!({ "bundle_id": bundle_id }));
    }

    // 换了屏幕、分辨率、合上盖子接外屏:重新挑屏幕、放窗口,并把新的排版告诉页面(它会按新的刘海重算大小再报回来)。
    #[no_mangle]
    extern "C" fn cc_island_screen_changed() {
        let Some(metrics) = screen() else { return; };
        // 换了屏幕,上一块屏上算的大小不作数了:先回到初始大小,等页面重报。
        live().size = None;
        let layout = place(Some(metrics), None, false);
        emit("island://layout", layout);
    }

    async fn adopt(window: &WebviewWindow) -> Result<(), String> {
        let (done, adopted) = tokio::sync::oneshot::channel();
        let target = window.clone();
        // 原生窗口只许在主线程上碰。
        window.run_on_main_thread(move || {
            let ok = target.ns_window().map(|ns_window| unsafe { cc_island_adopt(ns_window) }).unwrap_or(false);
            let _ = done.send(ok);
        }).map_err(|err| format!("reach the island window: {err}"))?;
        if adopted.await.unwrap_or(false) { Ok(()) } else { Err("the island window could not become a non-activating panel".into()) }
    }

    pub(crate) async fn open(app: &AppHandle) -> Result<(), String> {
        static OPENING: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());
        let _opening = OPENING.lock().await;
        if app.get_webview_window(LABEL).is_some() { return Ok(()); }
        let _ = APP.set(app.clone());
        let metrics = screen().ok_or_else(|| "no screen to put the island on".to_string())?;
        let size = geometry::initial_size(&geometry::layout(&metrics));
        let window = WebviewWindowBuilder::new(app, LABEL, WebviewUrl::App("island.html".into()))
            .title("Tendhearth CC")
            .inner_size(size.width, size.height)
            // 页面排好、报了大小才露面(set_size);在那之前窗口是看不见的。
            .visible(false)
            .focused(false)
            .focusable(false)
            .transparent(true)
            .decorations(false)
            .shadow(false)
            .resizable(false)
            .maximizable(false)
            .minimizable(false)
            .skip_taskbar(true)
            // 别的 app 在最前面时,第一下点击就要落到小岛的那一行上。
            .accept_first_mouse(true)
            .disable_drag_drop_handler()
            .build()
            .map_err(|err| format!("create island window: {err}"))?;
        if let Err(err) = adopt(&window).await {
            let _ = window.destroy();
            return Err(err);
        }
        *live() = Live::default();
        place(Some(metrics), Some(size), false);
        Ok(())
    }

    pub(crate) fn close(app: &AppHandle) {
        // 先把网页还给这个窗口、关掉面板、停掉监听,再销毁。
        unsafe { cc_island_release(); }
        *live() = Live::default();
        if let Some(window) = app.get_webview_window(LABEL) { let _ = window.destroy(); }
    }

    pub(crate) fn release() {
        unsafe { cc_island_release(); }
    }

    pub(crate) fn layout_reply() -> LayoutReply {
        let (metrics, frontmost) = (screen(), frontmost());
        let (layout, inside) = {
            let mut live = live();
            if let Some(metrics) = metrics { live.metrics = metrics; }
            (geometry::layout(&live.metrics), live.tracker.inside())
        };
        LayoutReply { notch_width: layout.notch_width, bar_height: layout.bar_height, inside, frontmost }
    }

    pub(crate) fn set_size(width: f64, height: f64) {
        place(None, Some(Size { width, height }), true);
    }
}

#[cfg(target_os = "macos")]
pub(crate) use mac::{layout_reply, set_size};

#[cfg(not(target_os = "macos"))]
pub(crate) fn layout_reply() -> LayoutReply {
    let layout = geometry::layout(&Default::default());
    LayoutReply { notch_width: layout.notch_width, bar_height: layout.bar_height, inside: false, frontmost: None }
}

#[cfg(not(target_os = "macos"))]
pub(crate) fn set_size(_width: f64, _height: f64) {}

/// 桌面 app 启动时调:这台电脑上开着就把小岛建出来。
pub(crate) fn start(app: &AppHandle) {
    if !status(app).enabled { return; }
    #[cfg(target_os = "macos")]
    {
        let app = app.clone();
        tauri::async_runtime::spawn(async move {
            if let Err(err) = mac::open(&app).await { eprintln!("island: {err}"); }
        });
    }
}

/// 开或关,并记下来。没建成不记「开」:下次启动不会对着一个建不出来的窗口再试。
pub(crate) async fn set_enabled(app: &AppHandle, enabled: bool) -> Result<Status, String> {
    if !supported() { return Err("the island exists only on macOS".into()); }
    let path = settings_path(app).ok_or_else(|| "no app data directory for the island setting".to_string())?;
    #[cfg(target_os = "macos")]
    {
        if enabled { mac::open(app).await?; } else { mac::close(app); }
        if let Err(err) = save_settings(&path, &Settings { enabled }) {
            if enabled { mac::close(app); }
            return Err(format!("save island setting: {err}"));
        }
    }
    #[cfg(not(target_os = "macos"))]
    let _ = (path, enabled);
    Ok(status(app))
}

/// 桌面 app 退出前调:把网页还给 Tauri 的那个窗口、关掉面板,它自己的收尾才照常跑。
pub(crate) fn shutdown() {
    #[cfg(target_os = "macos")]
    mac::release();
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::island_geometry::{frame, ScreenMetrics, Size};

    #[test]
    fn missing_or_broken_settings_mean_off() {
        assert_eq!(parse_settings(b""), Settings { enabled: false });
        assert_eq!(parse_settings(b"not json"), Settings { enabled: false });
        assert_eq!(parse_settings(b"{}"), Settings { enabled: false });
        assert_eq!(parse_settings(br#"{"enabled":"yes"}"#), Settings { enabled: false });
        assert_eq!(parse_settings(br#"{"enabled":true,"later":1}"#), Settings { enabled: true });
    }

    #[test]
    fn settings_round_trip_through_the_ui_directory() {
        let dir = std::env::temp_dir().join(format!("cc-island-settings-{}-{:?}", std::process::id(), std::thread::current().id()));
        let _ = std::fs::remove_dir_all(&dir);
        let path = dir.join("ui").join(FILE_NAME);
        assert_eq!(load_settings(&path), Settings { enabled: false });
        save_settings(&path, &Settings { enabled: true }).expect("save");
        assert_eq!(load_settings(&path), Settings { enabled: true });
        assert_eq!(std::fs::read_to_string(&path).expect("read"), r#"{"enabled":true}"#);
        save_settings(&path, &Settings { enabled: false }).expect("save again");
        assert_eq!(load_settings(&path), Settings { enabled: false });
        // 旁边没有留下写到一半的临时文件
        let left: Vec<_> = std::fs::read_dir(path.parent().expect("parent")).expect("list").filter_map(Result::ok).map(|e| e.file_name()).collect();
        assert_eq!(left, vec![std::ffi::OsString::from(FILE_NAME)]);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn oversized_settings_file_is_ignored() {
        let dir = std::env::temp_dir().join(format!("cc-island-big-{}-{:?}", std::process::id(), std::thread::current().id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).expect("dir");
        let path = dir.join(FILE_NAME);
        let padded = format!(r#"{{"enabled":true,"pad":"{}"}}"#, "x".repeat(MAX_BYTES as usize));
        std::fs::write(&path, padded).expect("write");
        assert_eq!(load_settings(&path), Settings { enabled: false });
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn commands_answer_only_their_own_window() {
        assert!(only_from("main", "main").is_ok());
        assert!(only_from(LABEL, LABEL).is_ok());
        assert!(only_from("companion", "main").is_err());
        assert!(only_from("main", LABEL).is_err());
    }

    fn tracker() -> Tracker {
        let screen = ScreenMetrics { x: 0.0, y: 0.0, width: 1512.0, height: 982.0, safe_top: 32.0, aux_left: 663.5, aux_right: 663.5, menu_bar: 32.0, status_bar: 24.0 };
        let mut tracker = Tracker::default();
        tracker.set_frame(frame(&screen, Size { width: 420.0, height: 272.0 }));
        tracker
    }

    #[test]
    fn pointer_reports_entering_moving_and_leaving_once_each() {
        let mut t = tracker();
        assert_eq!(t.pointer(100.0, 500.0), None);
        assert!(!t.inside());
        assert_eq!(t.pointer(700.0, 912.0), Some(PointerEvent { inside: true, x: Some(154), y: Some(70) }));
        assert!(t.inside());
        // 没挪地方(不到一个点):不重复说
        assert_eq!(t.pointer(700.2, 912.1), None);
        assert_eq!(t.pointer(700.0, 900.0), Some(PointerEvent { inside: true, x: Some(154), y: Some(82) }));
        assert_eq!(t.pointer(100.0, 500.0), Some(PointerEvent { inside: false, x: None, y: None }));
        assert_eq!(t.pointer(90.0, 480.0), None);
        assert!(!t.inside());
    }

    #[test]
    fn shrinking_the_window_from_under_a_still_pointer_reports_leaving() {
        let screen = ScreenMetrics { x: 0.0, y: 0.0, width: 1512.0, height: 982.0, safe_top: 32.0, aux_left: 663.5, aux_right: 663.5, menu_bar: 32.0, status_bar: 24.0 };
        let mut t = tracker();
        assert!(t.pointer(700.0, 912.0).is_some());
        t.set_frame(frame(&screen, Size { width: 321.0, height: 32.0 }));
        // 原生那边放好窗口后会把同一个位置再报一次
        assert_eq!(t.pointer(700.0, 912.0), Some(PointerEvent { inside: false, x: None, y: None }));
    }

    #[test]
    fn pointer_event_omits_the_position_when_outside() {
        let inside = serde_json::to_value(PointerEvent { inside: true, x: Some(3), y: Some(4) }).expect("json");
        assert_eq!(inside, serde_json::json!({ "inside": true, "x": 3, "y": 4 }));
        let outside = serde_json::to_value(PointerEvent { inside: false, x: None, y: None }).expect("json");
        assert_eq!(outside, serde_json::json!({ "inside": false }));
    }

    #[test]
    fn island_is_macos_only() {
        assert_eq!(supported(), cfg!(target_os = "macos"));
    }
}
