mod cli_setup;
// wechat-cc desktop installer — Tauri command surface.
//
// The bundled `wechat-cc-cli` sidecar (a `bun build --compile`d
// self-contained binary built from the project's cli.ts) is the single
// source of truth for every CLI operation the GUI invokes. There is no
// dependency on a system-installed `bun`, no requirement for a cloned
// wechat-cc source tree, and no PATH lookup — the sidecar lives inside
// the .app/.exe/.deb bundle and is resolved by tauri-plugin-shell.

pub mod bundle_migrate;
#[cfg(all(feature = "qa-webdriver", not(debug_assertions)))]
compile_error!("The embedded QA driver must never be included in a release application");
pub mod daemon_mode;
mod daemon_info;
mod companion_placement;
mod companion_motion;
mod companion_drag;
mod html_preview;
mod nav_guard;
mod main_navigation;
mod island;
mod island_geometry;
mod island_quota;
#[cfg(any(test, feature = "qa-webdriver"))]
mod qa_webdriver;

#[cfg(test)]
mod workbench_folder_tests;
#[cfg(test)]
mod native_io_tests;

use serde_json::Value;
use std::path::PathBuf;
use std::sync::Mutex;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use tauri::{AppHandle, Emitter, LogicalSize, Manager, State, WebviewUrl, WebviewWindow, WebviewWindowBuilder};
use tauri_plugin_shell::process::CommandEvent;
use tauri_plugin_shell::ShellExt;

#[tauri::command]
async fn wechat_cli_json(app: AppHandle, args: Vec<String>) -> Result<Value, String> {
    let stdout = run_sidecar(&app, args).await?;
    serde_json::from_str(&stdout)
        .map_err(|err| format!("invalid JSON from wechat-cc: {err}\n{stdout}"))
}

// Reads payload via a temp file instead of stdout. The bun --compile CLI
// loses bytes when pushing MB-sized JSON (sessions read-jsonl) through a
// pipe — pipe-buffer fills, EAGAIN, writes drop. The CLI's --out-file flag
// dumps the JSON to disk synchronously and prints just the small envelope
// {ok, out_file, bytes} on stdout, which we then read from disk.
#[tauri::command]
async fn wechat_cli_json_via_file(app: AppHandle, args: Vec<String>) -> Result<Value, String> {
    let id: u64 = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_nanos() as u64)
        .unwrap_or(0);
    let tmp = std::env::temp_dir().join(format!("wechat-cc-{id}-{}.json", std::process::id()));
    let tmp_str = tmp.to_string_lossy().to_string();
    let mut full_args = args;
    full_args.push("--out-file".into());
    full_args.push(tmp_str.clone());
    let _ = run_sidecar(&app, full_args).await?;
    let body = std::fs::read_to_string(&tmp).map_err(|err| format!("read {tmp_str}: {err}"))?;
    let _ = std::fs::remove_file(&tmp);
    serde_json::from_str(&body).map_err(|err| format!("invalid JSON in {tmp_str}: {err}"))
}

#[tauri::command]
async fn wechat_cli_text(app: AppHandle, args: Vec<String>) -> Result<String, String> {
    run_sidecar(&app, args).await
}

// Direct file save — sidesteps the missing tauri-plugin-dialog/-fs.
// Without it, `<a download>.click()` blob downloads silently no-op in the
// Tauri webview: with no download handler wry answers every download with
// WKNavigationActionPolicy::Cancel (re-checked 2026-10-05 — the workbench's
// 「下载」 buttons had been dead in the real app). Every save goes to
// $HOME/Downloads; only the basename of `filename` is used, and an existing
// file is never overwritten — "name (1).ext", "name (2).ext", ….
fn write_download(filename: &str, bytes: &[u8]) -> Result<String, String> {
    let home = std::env::var("HOME")
        .or_else(|_| std::env::var("USERPROFILE"))
        .map_err(|err| format!("cannot resolve home dir: {err}"))?;
    let downloads = std::path::PathBuf::from(home).join("Downloads");
    write_download_in(&downloads, filename, bytes)
}

fn write_download_in(
    downloads: &std::path::Path,
    filename: &str,
    bytes: &[u8],
) -> Result<String, String> {
    std::fs::create_dir_all(downloads).map_err(|err| format!("mkdir {}: {err}", downloads.display()))?;
    let basename = std::path::Path::new(filename)
        .file_name()
        .ok_or_else(|| "empty filename".to_string())?
        .to_string_lossy()
        .to_string();
    if basename.is_empty() || basename == "." || basename == ".." {
        return Err(format!("illegal filename: {filename}"));
    }
    let path = std::path::Path::new(&basename);
    let stem = path.file_stem().map(|s| s.to_string_lossy().to_string()).unwrap_or_else(|| basename.clone());
    let ext = path.extension().map(|e| format!(".{}", e.to_string_lossy())).unwrap_or_default();
    for n in 0..1000u32 {
        let name = if n == 0 { basename.clone() } else { format!("{stem} ({n}){ext}") };
        let target = downloads.join(&name);
        match std::fs::OpenOptions::new().write(true).create_new(true).open(&target) {
            Ok(mut file) => {
                use std::io::Write;
                if let Err(err) = file.write_all(bytes) {
                    // Only this create_new branch owns the target. Close it
                    // before removal (required on Windows); existing paths
                    // never reach this cleanup.
                    drop(file);
                    let cleanup = std::fs::remove_file(&target);
                    let detail = cleanup
                        .err()
                        .map(|err| format!("; remove partial download: {err}"))
                        .unwrap_or_default();
                    return Err(format!("write {}: {err}{detail}", target.display()));
                }
                return Ok(target.to_string_lossy().to_string());
            }
            Err(err) if err.kind() == std::io::ErrorKind::AlreadyExists => continue,
            Err(err) => return Err(format!("write {}: {err}", target.display())),
        }
    }
    Err(format!("too many files named {basename} in Downloads"))
}

#[tauri::command]
fn save_text_file(filename: String, content: String) -> Result<String, String> {
    write_download(&filename, content.as_bytes())
}

/// Binary-safe sibling of save_text_file (workbench outputs, attachments).
#[tauri::command]
fn save_file(filename: String, data_b64: String) -> Result<String, String> {
    use base64::{engine::general_purpose::STANDARD, Engine};
    let bytes = STANDARD.decode(data_b64.as_bytes()).map_err(|err| format!("invalid base64: {err}"))?;
    write_download(&filename, &bytes)
}

#[tauri::command]
fn render_qr_svg(text: String) -> Result<String, String> {
    use qrcode::render::svg;
    use qrcode::QrCode;
    let code = QrCode::new(text.as_bytes()).map_err(|err| format!("qr encode failed: {err}"))?;
    Ok(code
        .render::<svg::Color<'_>>()
        .min_dimensions(220, 220)
        .quiet_zone(true)
        .dark_color(svg::Color("#111111"))
        .light_color(svg::Color("#ffffff"))
        .build())
}

fn companion_screen(monitor: &tauri::Monitor) -> companion_placement::Screen {
    let area = monitor.work_area();
    companion_placement::Screen {
        name: monitor.name().cloned(),
        x: f64::from(area.position.x), y: f64::from(area.position.y),
        width: f64::from(area.size.width), height: f64::from(area.size.height),
        scale: monitor.scale_factor(),
    }
}

// Use current work areas (excluding menu bars/taskbars), never cached display
// dimensions. Monitor APIs are fallible during a display configuration change.
fn companion_screens(window: &WebviewWindow) -> (Vec<companion_placement::Screen>, usize) {
    let preferred = window.current_monitor().ok().flatten()
        .or_else(|| window.primary_monitor().ok().flatten()).map(|m| companion_screen(&m));
    let mut screens: Vec<_> = window.available_monitors().unwrap_or_default().iter().map(companion_screen).collect();
    let index = preferred.map(|screen| {
        screens.iter().position(|s| s == &screen).unwrap_or_else(|| { screens.push(screen); screens.len() - 1 })
    }).unwrap_or(0);
    (screens, index)
}

fn companion_layout(window: &WebviewWindow) -> Option<companion_placement::Layout> {
    let scale = window.scale_factor().ok()?;
    if !scale.is_finite() || scale <= 0.0 { return None; }
    let size = window.inner_size().ok()?.to_logical::<f64>(scale);
    let origin = window.outer_position().ok()?;
    Some(companion_placement::Layout { scale, x: f64::from(origin.x), y: f64::from(origin.y), width: size.width, height: size.height })
}

fn apply_companion_layout(window: &WebviewWindow, layout: &companion_placement::Layout) -> Result<(), String> {
    window.set_size(LogicalSize::new(layout.width, layout.height))
        .map_err(|err| format!("resize companion window: {err}"))?;
    let position: tauri::Position = match companion_placement::native_position(layout, cfg!(target_os = "macos")) {
        companion_placement::NativePosition::Logical(x, y) => tauri::LogicalPosition::new(x, y).into(),
        companion_placement::NativePosition::Physical(x, y) => tauri::PhysicalPosition::new(x, y).into(),
    };
    window.set_position(position).map_err(|err| format!("position companion window: {err}"))
}

struct CompanionPlacementAdapter<'a>(&'a WebviewWindow);
impl companion_placement::PlacementAdapter for CompanionPlacementAdapter<'_> {
    fn apply(&mut self, desired: &companion_placement::Layout) -> Result<(), String> {
        apply_companion_layout(self.0, desired)
    }
    fn observed(&mut self) -> Option<companion_placement::Layout> { companion_layout(self.0) }
    fn persist(&mut self, observed: &companion_placement::Layout) {
        remember_companion_layout(self.0, observed);
    }
}

async fn apply_companion_confirmed(window: &WebviewWindow, desired: &companion_placement::Layout, persist: bool) -> Result<(), String> {
    companion_placement::apply_confirmed(
        &mut CompanionPlacementAdapter(window), desired, cfg!(target_os = "macos"), persist,
        || tokio::time::sleep(std::time::Duration::from_millis(20)),
    ).await
}

fn companion_placement_path(window: &WebviewWindow) -> Option<PathBuf> {
    window.app_handle().path().app_data_dir().ok().map(|dir| dir.join("ui").join(companion_placement::FILE_NAME))
}

fn remember_companion_layout(window: &WebviewWindow, layout: &companion_placement::Layout) {
    // All entry points (debounce, close, quit and explicit controls) share this guard.
    if companion_motion_state().lock().map(|s| s.temporary()).unwrap_or(true) { return; }
    persist_companion_user_layout(window,layout);
}

// Only confirmed user geometry or a validated user-resized original anchor.
fn persist_companion_user_layout(window: &WebviewWindow, layout: &companion_placement::Layout) {
    let placement = (|| {
        let visible = window.is_visible().ok()?;
        let minimized = window.is_minimized().ok()?;
        let monitor = window.current_monitor().ok().flatten()?;
        companion_placement::capture(&companion_screen(&monitor), layout, visible, minimized)
    })();
    if let (Some(path), Some(placement)) = (companion_placement_path(window), placement) {
        let _ = companion_placement::save(&path, &placement);
    }
}

fn remember_companion_placement(window: &WebviewWindow) {
    if let Some(layout) = companion_layout(window) { remember_companion_layout(window, &layout); }
}

fn remember_companion_resize(window: &WebviewWindow) {
    if COMPANION_PLACING.load(Ordering::SeqCst) {return}
    let (screens,preferred)=companion_screens(window);
    let resized=companion_layout(window).and_then(|observed|screens.get(preferred).and_then(|screen| {
        companion_motion_state().lock().ok()?.resize_anchor(screen,&observed,cfg!(target_os="macos"))
    }));
    if let Some(anchor)=resized {
        COMPANION_MOVE_GEN.fetch_add(1,Ordering::SeqCst);
        persist_companion_user_layout(window,&anchor);
    } else {remember_companion_placement_soon(window)}
}

// 拖动 / 拉边改大小只发 Moved/Resized,以前只在 CloseRequested 才存;Cmd+Q、更新后重启、
// 崩溃都不走 CloseRequested ⇒ 拖到的位置丢了。停手 500ms 后存一次(代数去抖)。
// 恢复期间不存:恢复的结果可能是「原显示器拔了」的退路位置,存了会覆盖用户真正放的地方。
static COMPANION_PLACING: AtomicBool = AtomicBool::new(false);
static COMPANION_MOVE_GEN: AtomicU64 = AtomicU64::new(0);
fn companion_motion_state() -> &'static Mutex<companion_motion::MotionSession> {
    static MOTION: std::sync::OnceLock<Mutex<companion_motion::MotionSession>> = std::sync::OnceLock::new();
    MOTION.get_or_init(|| Mutex::new(companion_motion::MotionSession::default()))
}
fn stop_companion_idle_motion() {
    if let Ok(mut state) = companion_motion_state().lock() { state.stop(); }
    COMPANION_MOVE_GEN.fetch_add(1, Ordering::SeqCst);
}
fn companion_user_layout(window: &WebviewWindow) -> Option<companion_placement::Layout> {
    stop_companion_idle_motion();
    companion_motion_state().lock().ok().and_then(|s| s.anchor().cloned()).or_else(|| companion_layout(window))
}
fn adopt_companion_layout(window: &WebviewWindow, persist: bool) {
    if let Ok(mut state) = companion_motion_state().lock() { state.adopt(); }
    COMPANION_MOVE_GEN.fetch_add(1, Ordering::SeqCst);
    if persist { remember_companion_placement(window); }
}
// 两次 open 挤在一起时,第二次会在第一次「从磁盘恢复」还没完时抓默认位置并提前 show,
// 谁赢看时序;串行化整个 open。
static COMPANION_OPENING: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

fn remember_companion_placement_soon(window: &WebviewWindow) {
    if COMPANION_PLACING.load(Ordering::SeqCst) || companion_motion_state().lock().map(|s|s.temporary()).unwrap_or(true) { return; }
    let generation = COMPANION_MOVE_GEN.fetch_add(1, Ordering::SeqCst) + 1;
    let window = window.clone();
    tauri::async_runtime::spawn(async move {
        tokio::time::sleep(std::time::Duration::from_millis(500)).await;
        if COMPANION_MOVE_GEN.load(Ordering::SeqCst) == generation && !COMPANION_PLACING.load(Ordering::SeqCst) {
            remember_companion_placement(&window);
        }
    });
}

async fn restore_companion_placement(window: &WebviewWindow, from_disk: bool) {
    stop_companion_idle_motion();
    COMPANION_PLACING.store(true, Ordering::SeqCst);
    if restore_companion_placement_inner(window, from_disk).await {
        if let Ok(mut state) = companion_motion_state().lock() { state.adopt(); }
    }
    // 恢复本身触发的 Moved 已经排了去抖,换代让它们作废。
    COMPANION_MOVE_GEN.fetch_add(1, Ordering::SeqCst);
    COMPANION_PLACING.store(false, Ordering::SeqCst);
}

async fn restore_companion_placement_inner(window: &WebviewWindow, from_disk: bool) -> bool {
    let (screens, preferred) = companion_screens(window);
    let transient=companion_motion_state().lock().ok().and_then(|s|s.saved());
    let saved = if transient.is_some() { transient } else if from_disk {
        companion_placement_path(window).and_then(|path| companion_placement::load(&path))
    } else {
        // Existing hidden windows retain their current bounds, while also
        // recovering from a disconnected display before they become visible.
        companion_layout(window).and_then(|layout| screens.get(preferred).and_then(|screen| companion_placement::capture(screen, &layout, true, false)))
    };
    if let Some(layout) = companion_placement::restore(saved.as_ref(), &screens, preferred, cfg!(target_os = "macos")) {
        return apply_companion_confirmed(window, &layout, false).await.is_ok();
    }
    false
}

// Opens the companion as its own transparent desktop window. The aquarium
// itself remains a regular webview page, so it can reuse the same Canvas scene
// and assets as the dashboard rather than keeping a second animation engine in
// Rust. A second request focuses the existing window instead of stacking copies.
// ASYNC on purpose (2026-08-25, Windows 卡死 fix): Tauri v2's documented
// rule is that creating a webview window inside a SYNCHRONOUS command
// deadlocks on Windows — wry marshals window creation onto the main thread
// while the sync command may itself be blocking that thread. `async fn`
// moves the command off the main thread, which is the officially
// recommended fix. macOS never deadlocked here; behavior there is unchanged.
#[tauri::command]
async fn open_companion_window(app: AppHandle) -> Result<(), String> {
    let _opening = COMPANION_OPENING.lock().await;
    if let Some(window) = app.get_webview_window("companion") {
        let _ = window.unminimize();
        restore_companion_placement(&window, false).await;
        window.show().map_err(|err| format!("show companion window: {err}"))?;
        window.set_focus().map_err(|err| format!("focus companion window: {err}"))?;
        return Ok(());
    }

    let builder = WebviewWindowBuilder::new(
        &app,
        "companion",
        WebviewUrl::App("companion-window.html".into()),
    )
    .title("CC")
    // Desktop mode begins at the compact size, so it behaves like a quiet
    // companion rather than competing with the main workspace. The user can
    // expand it at any time with the in-window + control.
    .inner_size(240.0, 300.0)
    .min_inner_size(200.0, 250.0)
    .max_inner_size(600.0, 750.0)
    .visible(false)
    // CC is a window-drag surface; file uploads belong to the main workspace.
    .disable_drag_drop_handler()
    // The first press must reach CC even while another application is active.
    .accept_first_mouse(true)
    .transparent(true)
    .decorations(false)
    .always_on_top(true)
    .skip_taskbar(true)
    .resizable(true)
    // No drag region and no maximize: a still double-click on CC must never
    // zoom this transparent always-on-top window to the whole display.
    .maximizable(false);

    // Windows: an undecorated window keeps its DWM shadow by default, which
    // paints an opaque halo/flicker around a TRANSPARENT window. Drop it.
    #[cfg(target_os = "windows")]
    let builder = builder.shadow(false);

    let window = builder
        .build()
        .map_err(|err| format!("create companion window: {err}"))?;
    // Restore before showing. Corrupt/unwritable UI preferences cannot block
    // opening; persistence is deliberately independent of daemon config.
    restore_companion_placement(&window, true).await;
    let on_close = window.clone();
    window.on_window_event(move |event| {
        match event {
            tauri::WindowEvent::CloseRequested { .. } => remember_companion_placement(&on_close),
            tauri::WindowEvent::Moved(_) => remember_companion_placement_soon(&on_close),
            tauri::WindowEvent::Resized(_) => remember_companion_resize(&on_close),
            _ => {}
        }
    });
    window.show().map_err(|err| format!("show companion window: {err}"))?;

    Ok(())
}

// 关掉主窗口 = 销毁它(全程没有 hide-on-close),而常驻置顶的浮窗还吊着进程 ——
// 「关了主窗口只留桌宠」正是这个功能的主场景。这时点包袱得先把窗口重建回来,
// 再导航;但新窗口的前端还没 listen,事件发出去就丢了,所以目的地先存这儿,
// 由前端 boot 完成后调 take_pending_navigate 主动来取。
struct PendingNavigate(Mutex<main_navigation::NavigationInbox>);
static MAIN_OPENING: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

#[tauri::command]
async fn show_main_window(
    app: AppHandle,
    page: Option<String>,
    task_id: Option<String>,
    pending: State<'_, PendingNavigate>,
) -> Result<(), String> {
    let destination = main_navigation::Destination::new(page, task_id)?;
    let _opening = MAIN_OPENING.lock().await;
    let main = app.get_webview_window("main");
    let live = pending.0.lock().map_err(|err| format!("pending navigate lock: {err}"))?
        .request(destination, main.is_some());
    if let Some(main) = main {
        main.show().map_err(|err| format!("show main window: {err}"))?;
        main.unminimize().map_err(|err| format!("unminimize main window: {err}"))?;
        main.set_focus().map_err(|err| format!("focus main window: {err}"))?;
        if let Some(target) = live {
            app.emit_to("main", "wechat-cc:navigate", target)
                .map_err(|err| format!("emit navigate: {err}"))?;
        }
        return Ok(());
    }
    let config = app.config().app.windows.iter().find(|w| w.label == "main").cloned()
        .ok_or_else(|| "no main window in tauri.conf.json".to_string())?;
    WebviewWindowBuilder::from_config(&app, &config)
        .map_err(|err| format!("main window config: {err}"))?.build()
        .map_err(|err| format!("create main window: {err}"))?;
    Ok(())
}

// Called only after the renderer has successfully installed its live listener.
#[tauri::command]
fn take_pending_navigate(pending: State<'_, PendingNavigate>) -> Option<Value> {
    pending.0.lock().ok().and_then(|mut inbox| inbox.take_ready()).map(|target| target.pending_value())
}

// Keep companion controls on the Rust side. Dynamic windows have a more
// restrictive capability surface than the main webview, whereas these
// commands always target the one trusted companion window by label.
#[tauri::command]
fn close_companion_window(app: AppHandle) -> Result<(), String> {
    let window = app
        .get_webview_window("companion")
        .ok_or_else(|| "companion window is not open".to_string())?;
    window
        .close()
        .map_err(|err| format!("close companion window: {err}"))
}

#[tauri::command]
fn start_companion_drag(app: AppHandle) -> Result<Option<companion_drag::Point>, String> {
    // A press stops autonomous movement but is not adoption: a click must not
    // save a temporary location. Only a confirmed manual move adopts it.
    stop_companion_idle_motion();
    let window = app
        .get_webview_window("companion")
        .ok_or_else(|| "companion window is not open".to_string())?;
    #[cfg(target_os = "macos")]
    {
        let position = window.outer_position().map_err(|err| format!("read companion drag origin: {err}"))?;
        let scale = window.scale_factor().map_err(|err| format!("read companion drag scale: {err}"))?;
        companion_drag::Point::from_physical(f64::from(position.x), f64::from(position.y), scale).map(Some)
    }
    #[cfg(not(target_os = "macos"))]
    {
        window.start_dragging().map_err(|err| format!("start companion drag: {err}"))?;
        Ok(None)
    }
}

#[tauri::command]
async fn move_companion_window(app: AppHandle, x: f64, y: f64) -> Result<(), String> {
    let requested = companion_drag::Point::new(x, y)?;
    let window = app.get_webview_window("companion").ok_or("companion window is not open")?;
    window.set_position(tauri::LogicalPosition::new(requested.x, requested.y))
        .map_err(|err| format!("position companion window: {err}"))?;
    for _ in 0..25 {
        tokio::time::sleep(std::time::Duration::from_millis(20)).await;
        if companion_layout(&window).is_some_and(|layout| requested.matches_physical(layout.x, layout.y, layout.scale)) { adopt_companion_layout(&window,false); return Ok(()); }
    }
    Err("companion drag position did not settle before timeout".into())
}

#[tauri::command]
fn finish_companion_drag(app: AppHandle) -> Result<(), String> {
    let window = app.get_webview_window("companion").ok_or("companion window is not open")?;
    remember_companion_placement(&window);
    Ok(())
}

#[tauri::command]
async fn companion_motion_context(app: AppHandle) -> Result<Option<companion_motion::MotionContext>, String> {
    // Other platforms retain their established native-managed drag/placement.
    if !cfg!(target_os="macos") { return Ok(None); }
    let window=app.get_webview_window("companion").ok_or("companion window is not open")?;
    if COMPANION_PLACING.load(Ordering::SeqCst)||!window.is_visible().unwrap_or(false)||window.is_minimized().unwrap_or(true){return Ok(None)}
    let (screens,preferred)=companion_screens(&window);
    let Some(screen)=screens.get(preferred) else {return Ok(None)};
    let mut state=companion_motion_state().lock().map_err(|_|"companion motion unavailable")?;
    let Some(origin)=state.anchor().cloned().or_else(||companion_layout(&window)) else {return Ok(None)};
    COMPANION_MOVE_GEN.fetch_add(1, Ordering::SeqCst);
    Ok(state.begin(screen,&origin))
}

#[tauri::command]
async fn step_companion_motion(app: AppHandle, token:u64, offset:f64) -> Result<(), String> {
    let window=app.get_webview_window("companion").ok_or("companion window is not open")?;
    let (screens,preferred)=companion_screens(&window);
    let screen=screens.get(preferred).ok_or("companion display unavailable")?;
    let visible=window.is_visible().unwrap_or(false)&&!window.is_minimized().unwrap_or(true)
        &&window.scale_factor().is_ok_and(|scale|(scale-screen.scale).abs()<1e-6);
    let mut state=companion_motion_state().lock().map_err(|_|"companion motion unavailable")?;
    let layout=state.step(token,offset,screen,visible).ok_or("companion motion expired or outside bounds")?;
    // Native event delivery may reenter placement capture; never hold its lock
    // across a window setter.
    drop(state);
    let position:tauri::Position=match companion_placement::native_position(&layout,cfg!(target_os="macos")) {
        companion_placement::NativePosition::Logical(x,y)=>tauri::LogicalPosition::new(x,y).into(),
        companion_placement::NativePosition::Physical(x,y)=>tauri::PhysicalPosition::new(x,y).into(),
    };
    window.set_position(position).map_err(|e|format!("move companion: {e}"))
}

#[tauri::command]
fn stop_companion_motion() { stop_companion_idle_motion(); }

#[tauri::command]
async fn resize_companion_window(app: AppHandle, direction: String) -> Result<(), String> {
    let window = app.get_webview_window("companion")
        .ok_or_else(|| "companion window is not open".to_string())?;
    let factor = match direction.as_str() {
        "in" => 1.12,
        "out" => 1.0 / 1.12,
        _ => return Err("invalid companion resize direction".to_string()),
    };
    let current = companion_user_layout(&window).ok_or_else(|| "cannot read companion layout".to_string())?;
    let (screens, preferred) = companion_screens(&window);
    let desired = screens.get(preferred).and_then(|screen| companion_placement::zoom(screen, &current, factor, cfg!(target_os = "macos")))
        .ok_or_else(|| "cannot resolve companion monitor".to_string())?;
    // Derive the requested size before queuing native setters. An immediate
    // read can still be the old geometry on macOS and must not undo the zoom.
    apply_companion_confirmed(&window, &desired, false).await?;
    adopt_companion_layout(&window,true); Ok(())
}

#[tauri::command]
async fn reset_companion_position(app: AppHandle) -> Result<(), String> {
    let window = app.get_webview_window("companion")
        .ok_or_else(|| "companion window is not open".to_string())?;
    let (screens, preferred) = companion_screens(&window);
    let size = companion_user_layout(&window);
    let (width, height) = size.map(|layout| (layout.width, layout.height)).unwrap_or((240.0, 300.0));
    let layout = companion_placement::edge(&screens, preferred, width, height, cfg!(target_os = "macos"))
        .ok_or_else(|| "cannot resolve companion monitor".to_string())?;
    apply_companion_confirmed(&window, &layout, false).await?;
    adopt_companion_layout(&window,true); Ok(())
}

// —— 屏幕顶上的小岛(src/island.rs)。开关归主窗口,排版和大小归小岛自己;别的窗口调一律拒绝。——
#[tauri::command]
fn island_status(window: WebviewWindow) -> Result<island::Status, String> {
    island::only_from(window.label(), "main")?;
    Ok(island::status(window.app_handle()))
}

#[tauri::command]
async fn island_set_enabled(window: WebviewWindow, enabled: bool) -> Result<island::Status, String> {
    island::only_from(window.label(), "main")?;
    let result = island::set_enabled(window.app_handle(), enabled).await;
    announce_island_status(window.app_handle());
    result
}

/// 开关有两个入口(主窗口「更多 › 实验」、macOS 应用菜单),哪边改了都让另一边跟上:菜单项的勾按记下来的设置打,
/// 主窗口开着就告诉它一声。
fn announce_island_status(app: &AppHandle) {
    let status = island::status(app);
    #[cfg(target_os = "macos")]
    {
        use tauri::menu::MenuItemKind;
        let app_submenu = app.menu().and_then(|menu| menu.items().ok()).and_then(|items| items.into_iter().next());
        if let Some(MenuItemKind::Submenu(app_submenu)) = app_submenu {
            if let Some(MenuItemKind::Check(item)) = app_submenu.get(island::MENU_ID) { let _ = item.set_checked(status.enabled); }
        }
    }
    let _ = app.emit_to("main", "island://status", status);
}

#[tauri::command]
fn island_layout(window: WebviewWindow) -> Result<island::LayoutReply, String> {
    island::only_from(window.label(), island::LABEL)?;
    Ok(island::layout_reply())
}

#[tauri::command]
fn island_set_size(window: WebviewWindow, width: f64, height: f64) -> Result<(), String> {
    island::only_from(window.label(), island::LABEL)?;
    island::set_size(width, height);
    Ok(())
}

/// 这台电脑上哪几家的额度快用完了(src/island_quota.rs)。读文件,所以不在主线程上做。
#[tauri::command(async)]
fn island_quota(window: WebviewWindow) -> Result<island_quota::Reply, String> {
    island::only_from(window.label(), island::LABEL)?;
    Ok(island_quota::reply(window.app_handle()))
}

// Spawn the bundled sidecar and collect its stdout. Stderr is forwarded as
// part of the error payload so callers (the wizard / dashboard) can render a
// useful message when something goes wrong. Termination with a non-zero exit
// code is treated as failure regardless of stdout content.
//
// Dev hot-reload (debug builds only): if a repo root is resolved — either
// from $WECHAT_CC_DEV_ROOT or by walking up from CARGO_MANIFEST_DIR and
// finding a cli.ts — bypass the bundled (and almost certainly stale)
// sidecar binary and shell out to `bun <root>/cli.ts <args>`. This way
// edits to cli.ts / src/**/*.ts take effect on the *next* invoke without
// re-running `bun build --compile`. Release builds (cfg(not(debug_assertions)))
// always use the sidecar so production has no path that depends on bun
// being on PATH or on a writable repo checkout.
// Where the bundled first-party plugins (e.g. wxvault) landed in the app's
// resource dir. `resources: ["../../../plugins/"]` in tauri.conf maps each `..`
// to `_up_`, so from $RESOURCE the dir is `_up_/_up_/_up_/plugins`. Probe the
// likely spots and return the first that exists; if none do we leave the env
// unset and the daemon falls back to its execPath logic (graceful, not a crash).
// Passed to the sidecar as WECHAT_CC_BUNDLED_PLUGINS_DIR (read by paths.ts)
// because the daemon can't portably derive the platform-specific resource path.
// Only a dir that really holds plugins counts (2026-09-30): the published
// installer ships README-only by design, and passing that empty shell used to
// stop the sidecar from looking anywhere else.
fn bundled_plugins_dir(app: &AppHandle) -> Option<PathBuf> {
    let base = app.path().resource_dir().ok()?;
    daemon_mode::find_plugins_in_resources(&base)
}

async fn run_sidecar(app: &AppHandle, args: Vec<String>) -> Result<String, String> {
    if cfg!(feature = "qa-webdriver") {
        return Err("CLI and daemon execution are disabled in the embedded UI QA application".into());
    }
    #[cfg(debug_assertions)]
    if let Some(root) = resolve_dev_repo_root() {
        return run_dev_bun(&root, args).await;
    }

    // tauri.macos.conf.json renames the macOS sidecar (externalBin) to
    // `tendhearth-cc-cli` — the name Activity Monitor shows. Other platforms keep
    // `wechat-cc-cli` (Windows scheduled task / systemd unit point at it).
    let sidecar_name = if cfg!(target_os = "macos") { bundle_migrate::SIDECAR_NAMES[0] } else { bundle_migrate::SIDECAR_NAMES[1] };
    let sidecar = app
        .shell()
        .sidecar(sidecar_name)
        .map_err(|err| format!("failed to resolve wechat-cc-cli sidecar: {err}"))?;

    let sidecar = match daemon_info::sidecar_state_dir() {
        Some(dir) => sidecar.env("WECHAT_STATE_DIR", dir.to_string_lossy().to_string()),
        None => sidecar,
    };

    // Point the sidecar at the bundled plugins dir (see bundled_plugins_dir).
    let sidecar = match bundled_plugins_dir(app) {
        Some(dir) => sidecar.env(
            "WECHAT_CC_BUNDLED_PLUGINS_DIR",
            dir.to_string_lossy().to_string(),
        ),
        None => sidecar,
    };

    let (mut rx, _child) = sidecar
        .args(args)
        .spawn()
        .map_err(|err| format!("failed to spawn wechat-cc-cli: {err}"))?;

    let mut stdout = Vec::<u8>::new();
    let mut stderr = Vec::<u8>::new();
    let mut exit_code: Option<i32> = None;

    while let Some(event) = rx.recv().await {
        match event {
            CommandEvent::Stdout(line) => {
                stdout.extend_from_slice(&line);
                stdout.push(b'\n');
            }
            CommandEvent::Stderr(line) => {
                stderr.extend_from_slice(&line);
                stderr.push(b'\n');
            }
            CommandEvent::Terminated(payload) => {
                exit_code = payload.code;
                break;
            }
            _ => {}
        }
    }

    let stdout_str = String::from_utf8_lossy(&stdout).trim().to_string();
    let stderr_str = String::from_utf8_lossy(&stderr).trim().to_string();
    if exit_code.unwrap_or(1) != 0 {
        if stderr_str.is_empty() {
            return Err(format!("wechat-cc-cli exited with code {:?}\n{stdout_str}", exit_code));
        }
        return Err(stderr_str);
    }
    Ok(stdout_str)
}

// Suppress unused warnings until streaming is wired through.
#[allow(dead_code)]
fn emit_log(app: &AppHandle, line: &str) {
    let _ = app.emit("wechat-cc:log", line);
}

// ─── Dev hot-reload helpers (debug builds only) ──────────────────────────────
// In release builds these vanish entirely (cfg-gated) — production never
// touches `bun` on PATH and never reads the repo checkout.

#[cfg(debug_assertions)]
fn resolve_dev_repo_root() -> Option<std::path::PathBuf> {
    // Priority 1: explicit env var. Lets the user point at a different
    // checkout (e.g. a feature branch) without recompiling the Rust shim.
    if let Ok(env_root) = std::env::var("WECHAT_CC_DEV_ROOT") {
        let p = std::path::PathBuf::from(env_root);
        if p.join("cli.ts").exists() {
            return Some(p);
        }
    }
    // Priority 2: walk up from CARGO_MANIFEST_DIR (baked in at compile
    // time = .../apps/desktop/src-tauri). Three levels up is the repo
    // root. Verify cli.ts is there before trusting it.
    let manifest = std::path::PathBuf::from(env!("CARGO_MANIFEST_DIR"));
    let guess = manifest.parent()?.parent()?.parent()?.to_path_buf();
    if guess.join("cli.ts").exists() {
        return Some(guess);
    }
    None
}

#[cfg(debug_assertions)]
async fn run_dev_bun(root: &std::path::Path, args: Vec<String>) -> Result<String, String> {
    use tokio::process::Command;
    let cli = root.join("cli.ts");
    // wait_with_output drains stdout+stderr concurrently and waits — no
    // risk of pipe-buffer deadlock on chatty subcommands.
    let mut command = Command::new("bun");
    if let Some(dir) = daemon_info::sidecar_state_dir() {
        command.env("WECHAT_STATE_DIR", dir);
    }
    let output = command
        .arg(cli)
        .args(&args)
        .current_dir(root)
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::piped())
        .spawn()
        .map_err(|err| format!("failed to spawn `bun cli.ts` (dev mode): {err}"))?
        .wait_with_output()
        .await
        .map_err(|err| format!("wait: {err}"))?;

    let stdout_str = String::from_utf8_lossy(&output.stdout).trim().to_string();
    let stderr_str = String::from_utf8_lossy(&output.stderr).trim().to_string();
    if !output.status.success() {
        if stderr_str.is_empty() {
            return Err(format!("`bun cli.ts` exited with {:?}\n{stdout_str}", output.status.code()));
        }
        return Err(stderr_str);
    }
    Ok(stdout_str)
}

// Returns the daemon's pid by matching command-line on bun.exe / node.exe.
// Win11 reparents schtasks-spawned processes under svchost so PID/parent
// chains break — command-line is the reliable signal. Returns None on
// non-Windows (the dashboard skips its pre/post check there). See PR3 #19.
//
// CREATE_NO_WINDOW (v0.5.4): the Tauri GUI is subsystem=2 (no console).
// `std::process::Command::new("powershell.exe")` defaults to inheriting
// the parent's console — but with no console to inherit, Windows
// allocates a fresh console window for the powershell child. Setting
// CREATE_NO_WINDOW (0x08000000) tells CreateProcess not to allocate
// any console at all. Without this, every "重启 daemon" click pops a
// PowerShell window. spawnSync from the Bun-compiled sidecar already
// gets this for free (Bun's compile sets the equivalent), but raw
// `std::process::Command` doesn't, so we set it explicitly here.
#[tauri::command]
fn wechat_daemon_pid() -> Option<u32> {
    #[cfg(target_os = "windows")]
    {
        use std::os::windows::process::CommandExt;
        use std::process::Command;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        let output = Command::new("powershell.exe")
            .args([
                "-NoProfile",
                "-NonInteractive",
                "-Command",
                "$p = Get-CimInstance Win32_Process -Filter \"Name = 'bun.exe' OR Name = 'node.exe'\" | Where-Object { $_.CommandLine -match 'wechat-cc' } | Select-Object -First 1; if ($p) { $p.ProcessId }",
            ])
            .creation_flags(CREATE_NO_WINDOW)
            .output()
            .ok()?;
        let s = String::from_utf8(output.stdout).ok()?;
        let trimmed = s.trim();
        if trimmed.is_empty() {
            return None;
        }
        trimmed.parse::<u32>().ok()
    }
    #[cfg(not(target_os = "windows"))]
    {
        None
    }
}

// macOS keeps the matter in UNNotificationContent.userInfo, including after
// replacement of the main webview. Other desktop platforms retain plugin delivery.
#[cfg(target_os = "macos")]
static NOTIFICATION_APP: std::sync::OnceLock<AppHandle> = std::sync::OnceLock::new();
#[cfg(target_os = "macos")]
extern "C" {
    fn cc_install_notifications() -> bool;
    fn cc_show_notification(title: *const std::ffi::c_char, body: *const std::ffi::c_char, matter_id: *const std::ffi::c_char);
}
#[cfg(target_os = "macos")]
#[no_mangle]
extern "C" fn cc_notification_clicked(id: *const std::ffi::c_char) {
    let Some(app) = NOTIFICATION_APP.get().cloned() else { return; };
    let id = if id.is_null() { None } else { unsafe { std::ffi::CStr::from_ptr(id) }.to_str().ok().map(str::to_owned) };
    let id = id.filter(|id| main_navigation::Destination::new(Some("workbench".into()), Some(id.clone())).is_ok());
    tauri::async_runtime::spawn(async move {
        let page = id.as_ref().map(|_| "workbench".to_string());
        let pending = app.state::<PendingNavigate>();
        let _ = show_main_window(app.clone(), page, id, pending).await;
    });
}
#[tauri::command]
fn notify_user(app: AppHandle, title: String, body: String, matter_id: Option<String>) -> Result<(), String> {
    #[cfg(target_os = "macos")]
    {
        use std::ffi::CString;
        // UNUserNotificationCenter requires an application bundle. Preserve the
        // plugin's Terminal fallback for unbundled development executables.
        if !unsafe { cc_install_notifications() } {
            use tauri_plugin_notification::NotificationExt;
            return app.notification().builder().title(&title).body(&body).show().map_err(|e| e.to_string());
        }
        let title = CString::new(title).map_err(|e| e.to_string())?;
        let body = CString::new(body).map_err(|e| e.to_string())?;
        let id = matter_id.map(CString::new).transpose().map_err(|e| e.to_string())?;
        let _ = NOTIFICATION_APP.set(app);
        unsafe { cc_show_notification(title.as_ptr(), body.as_ptr(), id.as_ref().map_or(std::ptr::null(), |id| id.as_ptr())); }
        Ok(())
    }
    #[cfg(not(target_os = "macos"))]
    {
        use tauri_plugin_notification::NotificationExt;
        let _ = matter_id;
        app.notification().builder().title(&title).body(&body).show().map_err(|e| e.to_string())
    }
}

// Direct /v1/health ping — reads the bearer token from the token file (0o600,
// rotated every boot) and issues a GET to http://127.0.0.1:<port>/v1/health.
// Returns true iff the response is HTTP 200. Returns an Err string on token
// read failure, network error, or timeout so the JS wrapper can log it; the
// caller always falls back to false.
//
// This must live in Rust (not JS) because the token file is mode 0o600 and
// the Tauri `fs` allowlist is intentionally NOT granted to the renderer.
// Pure HTTP — no subprocess spawned, no CREATE_NO_WINDOW needed.
#[tauri::command]
async fn wechat_health_ping(
    token_file_path: String,
    port: u16,
    timeout_ms: u32,
) -> Result<bool, String> {
    use std::time::Duration;
    use tokio::time::timeout;

    let token = std::fs::read_to_string(&token_file_path)
        .map(|s| s.trim().to_string())
        .map_err(|e| format!("token read error: {e}"))?;

    let url = format!("http://127.0.0.1:{port}/v1/health");
    let duration = Duration::from_millis(u64::from(timeout_ms));

    let result = timeout(duration, async {
        reqwest::Client::new()
            .get(&url)
            .header("x-cc-desktop-version", env!("CARGO_PKG_VERSION"))
            .header("Authorization", format!("Bearer {token}"))
            .send()
            .await
    })
    .await;

    match result {
        Ok(Ok(resp)) => Ok(resp.status().as_u16() == 200),
        Ok(Err(_)) => Ok(false),
        Err(_) => Ok(false), // timeout — treat as probe failure, not a hard error
    }
}

// /v1/health 的 version 段 + 本包自带的 CLI 版本。桌面更新器换入新 .app 后旧后台仍在跑
// (docs/cc-workbench.md 修订记录 09-16),重连诊断据此直说「后台还是旧版」。sidecar 由
// 仓库根 package.json 的版本构建,编译期把它包进来就是"本包期望的后台版本"。
const ROOT_PACKAGE_JSON: &str = include_str!("../../../../package.json");

#[tauri::command]
async fn wechat_health_version(
    token_file_path: String,
    port: u16,
    timeout_ms: u32,
) -> Result<serde_json::Value, String> {
    use std::time::Duration;
    use tokio::time::timeout;

    let expected = serde_json::from_str::<serde_json::Value>(ROOT_PACKAGE_JSON)
        .ok()
        .and_then(|v| v.get("version").and_then(|s| s.as_str()).map(str::to_string));
    let token = std::fs::read_to_string(&token_file_path)
        .map(|s| s.trim().to_string())
        .map_err(|e| format!("token read error: {e}"))?;
    let url = format!("http://127.0.0.1:{port}/v1/health");
    let duration = Duration::from_millis(u64::from(timeout_ms));
    let running = match timeout(duration, async {
        reqwest::Client::new()
            .get(&url)
            .header("x-cc-desktop-version", env!("CARGO_PKG_VERSION"))
            .header("Authorization", format!("Bearer {token}"))
            .send()
            .await
    })
    .await
    {
        Ok(Ok(resp)) if resp.status().as_u16() == 200 => resp
            .text()
            .await
            .ok()
            .and_then(|body| serde_json::from_str::<serde_json::Value>(&body).ok())
            .and_then(|body| body.get("version").cloned())
            .unwrap_or(serde_json::Value::Null),
        _ => serde_json::Value::Null,
    };
    Ok(serde_json::json!({ "running": running, "expected": expected }))
}

// App-conversation-channel bridge (voice arc Stage 0): proxies the webview
// to the daemon's POST /v1/companion/converse endpoint, which drives one
// real turn on the owner's own session and hands the reply back
// synchronously. Discovers the daemon's baseUrl + bearer token the same way
// the CLI/daemon do — <stateDir>/internal-api-info.json (written by
// registerInternalApi in src/daemon/internal-api/lifecycle.ts) holds
// {baseUrl, tokenFilePath, operatorTokenFilePath}; stateDir defaults to
// ~/.claude/channels/wechat, overridable via WECHAT_STATE_DIR (mirrors
// src/lib/config.ts STATE_DIR).
// Unlike wechat_health_ping (which receives port/token_file_path from JS,
// itself sourced from the doctor report), this command is self-contained —
// it has no doctor report to lean on, so it re-derives the same paths.
//
// Security (option B fix, see token-registry.ts's module doc comment):
// POST /v1/companion/converse is admin-tier, but the daemon-wide
// `tokenFilePath` token is only ever registered `trusted` (it's the
// shell-readable operator-CLI token — see index.ts's registerFileToken
// comment) so presenting it here always 403s. Instead this command reads
// the SEPARATE `operatorTokenFilePath` — a distinct admin-tier credential
// minted only for local-operator use. Anyone who can read that file already
// has local filesystem access as the machine owner (could read the WeChat
// data directly), so granting it admin is a deliberate, narrowly-scoped
// exception. Do NOT fall back to tokenFilePath here — that would either
// 403 (correct but confusing) or, worse, mask a real daemon/version
// mismatch where operatorTokenFilePath hasn't been written yet.
// Reply attachments (reply delivery, 2026-10-04): the daemon's converse body
// carries `attachments` (voice / sticker / file) and `narration`. A file
// attachment comes with its absolute `path`; that path never crosses into the
// webview. `webview_converse_reply` swaps it for an opaque, process-local token
// that only `reveal_reply_file` can turn back into a path — so the webview can
// only ever reveal a file the daemon itself attached to a reply, never an
// arbitrary path it makes up (same rule as open_workbench_folder: only an id
// crosses the boundary). Reveal only (`open -R`): opening an attached file
// could launch an app or script.
const REPLY_FILES_MAX: usize = 200;

fn reply_files() -> &'static Mutex<(u64, std::collections::VecDeque<(String, PathBuf)>)> {
    static FILES: std::sync::OnceLock<Mutex<(u64, std::collections::VecDeque<(String, PathBuf)>)>> = std::sync::OnceLock::new();
    FILES.get_or_init(|| Mutex::new((0, std::collections::VecDeque::new())))
}

fn remember_reply_file(path: &str) -> String {
    let mut guard = reply_files().lock().unwrap_or_else(|e| e.into_inner());
    guard.0 += 1;
    let token = format!("rf{}", guard.0);
    guard.1.push_back((token.clone(), PathBuf::from(path)));
    while guard.1.len() > REPLY_FILES_MAX {
        guard.1.pop_front();
    }
    token
}

fn reply_file_path(token: &str) -> Option<PathBuf> {
    let guard = reply_files().lock().unwrap_or_else(|e| e.into_inner());
    guard.1.iter().find(|(t, _)| t == token).map(|(_, p)| p.clone())
}

/// Daemon converse body → webview reply, with file paths replaced by ref tokens.
/// Attribution is optional and belongs to the actual reply, never a host default.
fn webview_converse_reply(body: &Value) -> Value {
    let reply = body.get("reply").and_then(|v| v.as_str()).unwrap_or_default();
    let narration: Vec<Value> = body
        .get("narration")
        .and_then(|v| v.as_array())
        .map(|a| a.iter().filter(|v| v.is_string()).cloned().collect())
        .unwrap_or_default();
    let attachments: Vec<Value> = body
        .get("attachments")
        .and_then(|v| v.as_array())
        .map(|a| {
            a.iter()
                .filter_map(|att| {
                    let mut obj = att.as_object()?.clone();
                    if obj.get("kind").and_then(|k| k.as_str()) == Some("file") {
                        let path = obj.remove("path");
                        if let Some(p) = path.as_ref().and_then(|p| p.as_str()) {
                            obj.insert("ref".into(), Value::String(remember_reply_file(p)));
                        }
                    }
                    Some(Value::Object(obj))
                })
                .collect()
        })
        .unwrap_or_default();
    let mut out = serde_json::json!({ "reply": reply, "attachments": attachments, "narration": narration });
    for key in ["speaker", "provider", "replyParts", "model", "agentId"] {
        if let Some(value) = body.get(key) {
            out[key] = value.clone();
        }
    }
    out
}

/// Reveal a file CC attached to a reply in Finder. Only a token minted by
/// agent_converse is accepted (see REPLY_FILES_MAX above).
#[tauri::command]
fn reveal_reply_file(token: String) -> Result<(), String> {
    if token.len() > 32 || !token.starts_with("rf") {
        return Err("invalid_reply_file".into());
    }
    let path = reply_file_path(&token).ok_or_else(|| "reply_file_unknown".to_string())?;
    if !path.is_absolute() || !path.is_file() {
        return Err("reply_file_missing".into());
    }
    #[cfg(target_os = "macos")]
    {
        std::process::Command::new("/usr/bin/open")
            .arg("-R")
            .arg(&path)
            .status()
            .map_err(|_| "reveal_reply_file_failed".to_string())
            .and_then(|st| if st.success() { Ok(()) } else { Err("reveal_reply_file_failed".into()) })
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = path;
        Err("reveal_reply_file_unsupported".into())
    }
}

#[tauri::command]
// `images`:此刻里拖进 / 粘进来的图(2026-10-05),原样 `[{ mime, data_b64 }]` 交给 daemon,
// 张数 / 大小 / 格式在 daemon 的路由里校验(网页层也先挡一道,免得白传)。
async fn agent_converse(text: String, images: Option<Vec<Value>>) -> Result<Value, String> {
    use std::time::Duration;
    use tokio::time::timeout;

    let daemon = daemon_info::DaemonInfo::discover()?;
    let base_url = daemon.base_url.as_str();
    let token = daemon.operator_token;

    let url = format!("{base_url}/v1/companion/converse");
    // Must outlast the daemon's own turn budget (turnTimeoutMs, default 10
    // minutes — bootstrap/index.ts): the converse route replies only when
    // the turn finishes, and a cold-start owner turn routinely runs past a
    // minute. A 60s client timeout dropped a completed 108s reply on the
    // floor (2026-08-24 一直没回复 bug): the sink captured it, the HTTP
    // response was written, and nobody was listening.
    let duration = Duration::from_secs(630);
    // reqwest's `json` feature is not enabled in this crate (see Cargo.toml —
    // default-features = false, only "rustls-tls"), so serialize the body by
    // hand rather than pull in a new feature flag.
    let body = match images {
        Some(list) if !list.is_empty() => serde_json::json!({ "text": text, "images": list }),
        _ => serde_json::json!({ "text": text }),
    };
    let payload = serde_json::to_string(&body)
        .map_err(|e| format!("failed to serialize request body: {e}"))?;

    let result = timeout(duration, async {
        reqwest::Client::new()
            .post(&url)
            .header("x-cc-desktop-version", env!("CARGO_PKG_VERSION"))
            .header("Authorization", format!("Bearer {token}"))
            .header("Content-Type", "application/json")
            .body(payload)
            .send()
            .await
    })
    .await;

    let resp = match result {
        Ok(Ok(resp)) => resp,
        Ok(Err(e)) => return Err(format!("request error: {e}")),
        Err(_) => return Err("request timed out".to_string()),
    };

    let status = resp.status();
    let body_text = resp
        .text()
        .await
        .map_err(|e| format!("failed to read response body ({status}): {e}"))?;
    let body: Value = serde_json::from_str(&body_text)
        .map_err(|e| format!("invalid JSON response ({status}): {e}\n{body_text}"))?;

    let ok = body.get("ok").and_then(|v| v.as_bool()).unwrap_or(false);
    if ok {
        Ok(webview_converse_reply(&body))
    } else {
        let err_msg = body
            .get("error")
            .and_then(|v| v.as_str())
            .map(|s| s.to_string())
            .unwrap_or_else(|| format!("request failed: {status}"));
        Err(err_msg)
    }
}

// App-conversation-channel bridge (voice arc Stage 1): proxies the webview
// to the daemon's POST /v1/companion/speak endpoint, which synthesizes reply
// audio for the given text and hands the bytes back as base64. Mirrors
// agent_converse above precisely — same operator-token discovery via
// <stateDir>/internal-api-info.json's operatorTokenFilePath (see that
// command's doc comment for the full security rationale on why the
// operator token, not tokenFilePath, is used here). Only the route and the
// response shape differ: {ok, audio_b64, mime} instead of {ok, reply}.
#[derive(serde::Serialize)]
struct SpeakOut {
    audio_b64: String,
    mime: String,
}

#[tauri::command]
async fn agent_speak(text: String) -> Result<SpeakOut, String> {
    use std::time::Duration;
    use tokio::time::timeout;

    let daemon = daemon_info::DaemonInfo::discover()?;
    let base_url = daemon.base_url.as_str();
    let token = daemon.operator_token;

    let url = format!("{base_url}/v1/companion/speak");
    let duration = Duration::from_secs(60);
    // reqwest's `json` feature is not enabled in this crate (see Cargo.toml —
    // default-features = false, only "rustls-tls"), so serialize the body by
    // hand rather than pull in a new feature flag.
    let payload = serde_json::to_string(&serde_json::json!({ "text": text }))
        .map_err(|e| format!("failed to serialize request body: {e}"))?;

    let result = timeout(duration, async {
        reqwest::Client::new()
            .post(&url)
            .header("x-cc-desktop-version", env!("CARGO_PKG_VERSION"))
            .header("Authorization", format!("Bearer {token}"))
            .header("Content-Type", "application/json")
            .body(payload)
            .send()
            .await
    })
    .await;

    let resp = match result {
        Ok(Ok(resp)) => resp,
        Ok(Err(e)) => return Err(format!("request error: {e}")),
        Err(_) => return Err("request timed out".to_string()),
    };

    let status = resp.status();
    let body_text = resp
        .text()
        .await
        .map_err(|e| format!("failed to read response body ({status}): {e}"))?;
    let body: Value = serde_json::from_str(&body_text)
        .map_err(|e| format!("invalid JSON response ({status}): {e}\n{body_text}"))?;

    let ok = body.get("ok").and_then(|v| v.as_bool()).unwrap_or(false);
    if ok {
        let audio_b64 = body
            .get("audio_b64")
            .and_then(|v| v.as_str())
            .unwrap_or_default()
            .to_string();
        let mime = body
            .get("mime")
            .and_then(|v| v.as_str())
            .unwrap_or_default()
            .to_string();
        Ok(SpeakOut { audio_b64, mime })
    } else {
        let err_msg = body
            .get("error")
            .and_then(|v| v.as_str())
            .map(|s| s.to_string())
            .unwrap_or_else(|| format!("request failed: {status}"));
        Err(err_msg)
    }
}

// agent_transcribe — voice arc Stage 2 (voice-in). POSTs an inbound audio clip
// (base64) to the daemon's POST /v1/companion/transcribe endpoint, which sends
// it to the gateway STT and returns the recognized text. Mirrors agent_speak
// precisely (same operator-token discovery + route-scoped credential); only the
// route, request body ({audio_b64, mime}) and response ({ok, text}) differ.
#[tauri::command]
async fn agent_transcribe(audio_b64: String, mime: String) -> Result<String, String> {
    use std::time::Duration;
    use tokio::time::timeout;

    let daemon = daemon_info::DaemonInfo::discover()?;
    let base_url = daemon.base_url.as_str();
    let token = daemon.operator_token;

    let url = format!("{base_url}/v1/companion/transcribe");
    // Transcription can be slower than TTS on a cold whisper model — allow 120s.
    let duration = Duration::from_secs(120);
    let payload = serde_json::to_string(&serde_json::json!({ "audio_b64": audio_b64, "mime": mime }))
        .map_err(|e| format!("failed to serialize request body: {e}"))?;

    let result = timeout(duration, async {
        reqwest::Client::new()
            .post(&url)
            .header("x-cc-desktop-version", env!("CARGO_PKG_VERSION"))
            .header("Authorization", format!("Bearer {token}"))
            .header("Content-Type", "application/json")
            .body(payload)
            .send()
            .await
    })
    .await;

    let resp = match result {
        Ok(Ok(resp)) => resp,
        Ok(Err(e)) => return Err(format!("request error: {e}")),
        Err(_) => return Err("request timed out".to_string()),
    };

    let status = resp.status();
    let body_text = resp
        .text()
        .await
        .map_err(|e| format!("failed to read response body ({status}): {e}"))?;
    let body: Value = serde_json::from_str(&body_text)
        .map_err(|e| format!("invalid JSON response ({status}): {e}\n{body_text}"))?;

    let ok = body.get("ok").and_then(|v| v.as_bool()).unwrap_or(false);
    if ok {
        Ok(body
            .get("text")
            .and_then(|v| v.as_str())
            .unwrap_or_default()
            .to_string())
    } else {
        let err_msg = body
            .get("error")
            .and_then(|v| v.as_str())
            .map(|s| s.to_string())
            .unwrap_or_else(|| format!("request failed: {status}"));
        Err(err_msg)
    }
}

// Owner-only workspace proxy — keeps the admin operator token in this host
// process instead of the webview.
//
// WHY (2026-07-28 security review of 45a5211): the customer-review workspace
// originally fetched the daemon straight from JS, obtaining the operator token
// through `wechat_cli_json ['daemon','api-info','--operator']`. That put an
// admin-tier credential in the renderer's heap for the first time — and
// `wechat_cli_json` applies no argument filtering in the production app, so
// any script that can run in the webview (a future innerHTML hole rendering
// content from a stranger agent, a poisoned frontend dep, devtools) could take
// it and then reach every route in the operator token's routeAllow, including
// POST /v1/companion/converse — i.e. speak to WeChat as the owner. This
// command restores the invariant the other three owner-only commands hold: the
// renderer names an operation, the token never leaves Rust.
//
// The customer-review routes stay `admin` rather than being demoted to
// `trusted` (the other obvious fix): ordinary chat sessions are minted
// `trusted` (tierNameFromProfile), so demoting would let anyone talking to the
// bot read the owner's private customer judgments.
// 一个宿主代理(架构终态 F5):以前 customer_review_api(主人工作区)和 workbench_api(工作台等)两个命令各管一半,
// 现在 webview 只调 daemon_request,这里按路由表(生成物)决定走哪一半;两半的行为(超时、正文上限、错误串、
// dev 隔离目录)和以前各自那个命令逐字一样。两份名单都不在就拒,绝不成为通用代理。
enum DaemonChannel {
    /// 路由表 `desktop.tauri` 的行(工作台、一件事、连接、手机配对、终端会话……)。
    Workbench,
    /// 路由表 `desktop.ownerWorkspace` 的行(待办、记下的想法)。
    OwnerWorkspace,
}

fn daemon_request_channel(method: &str, path: &str) -> Result<DaemonChannel, String> {
    if workbench_request_allowed(method, path) {
        return Ok(DaemonChannel::Workbench);
    }
    owner_workspace_request_check(method, path).map(|()| DaemonChannel::OwnerWorkspace)
        .map_err(|_| format!("daemon_request refuses request: {method} {path}"))
}

#[tauri::command]
async fn daemon_request(method: String, path: String, body: Option<String>, if_none_match: Option<String>) -> Result<String, String> {
    if cfg!(feature = "qa-webdriver") {
        return Err("Daemon requests are disabled in the embedded UI QA application".into());
    }
    match daemon_request_channel(&method, &path)? {
        DaemonChannel::Workbench => {
            let etag = if method == "GET" { if_none_match } else { None };
            workbench_call_conditional(method, path, body, etag).await
        },
        DaemonChannel::OwnerWorkspace => owner_workspace_call(method, path, body).await,
    }
}

// 主人工作区那一半(原 customer_review_api 命令;先过 owner_workspace_request_check)。
async fn owner_workspace_call(
    method: String,
    path: String,
    body: Option<String>,
) -> Result<String, String> {
    use std::time::Duration;
    use tokio::time::timeout;

    // Hard allow-list: this hands out admin authority, so it must never become
    // a generic daemon proxy. Reject anything outside the workspace's own
    // prefix, and any traversal-ish path, before touching the token.
    // 待办 workspace (2026-08-24) shares this channel: obligation list +
    // status writes, contact display names, reminder scheduling — all the
    // owner's own private data, exactly customer review's trust class.
    // Still a hard allow-list, still no generic proxying.
    owner_workspace_request_check(&method, &path)?;

    let daemon = daemon_info::DaemonInfo::discover()?;
    let base_url = daemon.base_url.as_str();
    let token = daemon.operator_token;

    let url = format!("{base_url}{path}");
    let result = timeout(Duration::from_secs(30), async {
        let client = reqwest::Client::new();
        let req = if method == "GET" {
            client.get(&url)
        } else {
            client
                .post(&url)
                .header("Content-Type", "application/json")
                .body(body.unwrap_or_else(|| "{}".to_string()))
        };
        req.header("x-cc-desktop-version", env!("CARGO_PKG_VERSION"))
            .header("Authorization", format!("Bearer {token}"))
            .send()
            .await
    })
    .await;

    let resp = match result {
        Ok(Ok(resp)) => resp,
        Ok(Err(e)) => return Err(format!("request error: {e}")),
        Err(_) => return Err("request timed out".to_string()),
    };
    let status = resp.status();
    let body_text = resp
        .text()
        .await
        .map_err(|e| format!("failed to read response body ({status}): {e}"))?;
    if !status.is_success() {
        let err_msg = serde_json::from_str::<Value>(&body_text)
            .ok()
            .and_then(|v| v.get("error").and_then(|e| e.as_str()).map(|s| s.to_string()))
            .unwrap_or_else(|| format!("HTTP {status}"));
        return Err(err_msg);
    }
    Ok(body_text)
}

// 放行名单是生成物(重构第二批 5a):路由表 packages/protocol/src/routes.ts 里 `desktop.tauri` 的行,
// `bun run gen:routes` 写进 generated/workbench-routes.json,这里编进二进制。别在这里手加路由。
// `scripts/route-registry.guard.test.ts` 盯着 JSON 与表一致;下面的测试用例照旧逐条核对行为。
const WORKBENCH_ROUTES_JSON: &str = include_str!("../generated/workbench-routes.json");

fn workbench_routes() -> &'static std::collections::HashSet<(String, String)> {
    static ROUTES: std::sync::OnceLock<std::collections::HashSet<(String, String)>> = std::sync::OnceLock::new();
    ROUTES.get_or_init(|| {
        let file: Value = serde_json::from_str(WORKBENCH_ROUTES_JSON).expect("generated/workbench-routes.json is valid JSON");
        file.get("tauri")
            .and_then(Value::as_array)
            .expect("generated/workbench-routes.json has a tauri array")
            .iter()
            .filter_map(Value::as_str)
            .filter_map(|key| key.split_once(' '))
            .map(|(method, route)| (method.to_owned(), route.to_owned()))
            .collect()
    })
}

// 主人工作区的放行名单也是生成物(2026-10-21):路由表里 `desktop.ownerWorkspace` 的行,gen:routes 写进同一份
// JSON 的 `ownerWorkspace`。主人工作区那一半(owner_workspace_call)按**路径**放行、GET / POST 都收 —— 和以前手写那六条一样
// (表里的方法只是记录;收紧成逐条方法是另一回事)。别在这里手加路由。
fn owner_workspace_routes() -> &'static std::collections::HashSet<String> {
    static ROUTES: std::sync::OnceLock<std::collections::HashSet<String>> = std::sync::OnceLock::new();
    ROUTES.get_or_init(|| {
        let file: Value = serde_json::from_str(WORKBENCH_ROUTES_JSON).expect("generated/workbench-routes.json is valid JSON");
        file.get("ownerWorkspace")
            .and_then(Value::as_array)
            .expect("generated/workbench-routes.json has an ownerWorkspace array")
            .iter()
            .filter_map(Value::as_str)
            .filter_map(|key| key.split_once(' '))
            .map(|(_method, route)| route.to_owned())
            .collect()
    })
}

/// 主人工作区那一半的门:路径不在名单 / 带 `..` ⇒ refuses path;方法不是 GET / POST ⇒ refuses method。
fn owner_workspace_request_check(method: &str, path: &str) -> Result<(), String> {
    let route = path.split('?').next().unwrap_or("");
    if !owner_workspace_routes().contains(route) || path.contains("..") {
        return Err(format!("daemon_request refuses path: {path}"));
    }
    if method != "GET" && method != "POST" {
        return Err(format!("daemon_request refuses method: {method}"));
    }
    Ok(())
}

fn workbench_request_allowed(method: &str, path: &str) -> bool {
    let route = path.split('?').next().unwrap_or("");
    if route.contains("..") {
        return false;
    }
    workbench_routes().contains(&(method.to_owned(), route.to_owned()))
}

// Workbench owns admin-only folder tasks and artifact snapshots. Keep its
// operator token in Rust and expose only the exact contract routes above.
fn validate_workbench_body(method: &str, path: &str, body: Option<&str>) -> Result<(), String> {
    let route = path.split('?').next().unwrap_or("");
    let limit = if route == "/v1/workbench/attachment" { 12 * 1024 * 1024 } else { 128 * 1024 };
    if method == "POST" && body.is_some_and(|value| value.len() > limit) {
        return Err("request_body_too_large".into());
    }
    Ok(())
}

// 工作台那一半(原 workbench_api 命令)。
async fn workbench_call(method: String, path: String, body: Option<String>) -> Result<String, String> {
    workbench_call_conditional(method, path, body, None).await
}

async fn workbench_call_conditional(method: String, path: String, body: Option<String>, etag: Option<String>) -> Result<String, String> {
    use std::time::Duration;
    use tokio::time::timeout;

    if !workbench_request_allowed(&method, &path) {
        return Err(format!("daemon_request refuses request: {method} {path}"));
    }
    validate_workbench_body(&method, &path, body.as_deref())?;
    let state_dir = daemon_info::state_dir()?;
    // Match the browser development proxy's isolated workbench runtime while
    // keeping companion/CLI discovery on WECHAT_STATE_DIR. Release builds
    // always use the shared daemon and do not read this development override.
    #[cfg(debug_assertions)]
    let state_dir = std::env::var("WECHAT_CC_WORKBENCH_STATE_DIR")
        .ok()
        .filter(|path| !path.trim().is_empty())
        .map(PathBuf::from)
        .unwrap_or(state_dir);
    let daemon = daemon_info::DaemonInfo::read(&state_dir)?;
    let base_url = daemon.base_url.as_str();
    let token = daemon.operator_token;
    let terminal_search = path.split('?').next() == Some("/v1/terminal/search");
    // EventKit can spend 15s checking permission, then 130s waiting for the user.
    // Setup permissions (screen recording / folders) wait up to ~2 minutes for someone to click 允许.
    let timeout_secs = if method == "POST" && (path == "/v1/calendar/enabled" || path == "/v1/permissions/request") { 160 } else { 35 };
    let url = format!("{base_url}{path}");
    let response = timeout(Duration::from_secs(timeout_secs), async {
        let client = reqwest::Client::new();
        let request = if method == "GET" { client.get(url) } else {
            client.post(url).header("Content-Type", "application/json").body(body.unwrap_or_else(|| "{}".into()))
        };
        let request = if let Some(etag) = etag { request.header("If-None-Match", etag) } else { request };
        request.header("x-cc-desktop-version", env!("CARGO_PKG_VERSION")).bearer_auth(token).send().await
    }).await.map_err(|_| "request timed out".to_string())?
      .map_err(|e| if terminal_search { "terminal_search_unavailable".to_owned() } else { format!("request error: {e}") })?;
    let status = response.status();
    if status == reqwest::StatusCode::NOT_MODIFIED { return Ok("{\"notModified\":true}".into()); }
    let response_body = response.text().await.map_err(|e| format!("failed to read response body ({status}): {e}"))?;
    if !status.is_success() {
        return Err(workbench_error_message(&response_body, &status.to_string()));
    }
    serde_json::from_str::<Value>(&response_body)
        .map_err(|e| format!("invalid JSON response ({status}): {e}"))?;
    Ok(response_body)
}

/// 工作台代理的错误串:只有回退一族(`rewind_*`)带 reason 时拼成 `code:reason`,桌面才说得出为什么;
/// 别的码一律原样(workbench.js / workbench-execution.js / workbench-attachments.js 按整串精确比对)。
fn workbench_error_message(body: &str, status: &str) -> String {
    serde_json::from_str::<Value>(body).ok()
        .and_then(|v| v.get("error").and_then(Value::as_str).map(|error| match v.get("reason").and_then(Value::as_str) {
            Some(reason) if error.starts_with("rewind_") => format!("{error}:{reason}"),
            _ => error.to_owned(),
        }))
        .unwrap_or_else(|| format!("HTTP {status}"))
}

#[tauri::command]
fn choose_workbench_folder() -> Result<Option<String>, String> {
    #[cfg(target_os = "macos")]
    {
        let output = std::process::Command::new("osascript")
            .args(["-e", "POSIX path of (choose folder with prompt \"选择工作台文件夹\")"])
            .output().map_err(|e| format!("open folder chooser: {e}"))?;
        if !output.status.success() {
            // AppleScript reports user cancellation on stderr; cancellation is
            // a normal empty result rather than a page error.
            return Ok(None);
        }
        let path = String::from_utf8(output.stdout).map_err(|e| format!("folder path is not UTF-8: {e}"))?;
        return Ok(Some(path.trim_end_matches(['\r', '\n']).to_string()));
    }
    #[cfg(not(target_os = "macos"))]
    Ok(None)
}

#[cfg(any(target_os = "macos", test))]
fn workbench_folder_path(task_id: &str, response: &str) -> Result<PathBuf, String> {
    let invalid = || "invalid_task_directory".to_string();
    let value: Value = serde_json::from_str(response).map_err(|_| invalid())?;
    let task = value.get("task").ok_or_else(invalid)?;
    if task.get("id").and_then(Value::as_str) != Some(task_id) { return Err(invalid()); }
    let path = PathBuf::from(task.get("path").and_then(Value::as_str).ok_or_else(invalid)?);
    if !path.is_absolute() || path.components().any(|part| matches!(part, std::path::Component::ParentDir | std::path::Component::CurDir)) {
        return Err(invalid());
    }
    Ok(path)
}

#[cfg(target_os = "macos")]
struct WorkbenchFolder {
    path: PathBuf,
    directory: std::fs::File,
    chain: Vec<(PathBuf, u64, u64)>,
}

#[cfg(target_os = "macos")]
fn workbench_folder_chain(path: &std::path::Path) -> Result<Vec<(PathBuf, u64, u64)>, String> {
    use std::os::unix::fs::MetadataExt;
    let invalid = || "invalid_task_directory".to_string();
    if !path.is_absolute() { return Err(invalid()); }
    let mut cursor = PathBuf::new();
    let mut chain = Vec::new();
    for component in path.components() {
        if matches!(component, std::path::Component::ParentDir | std::path::Component::CurDir) { return Err(invalid()); }
        cursor.push(component.as_os_str());
        let metadata = std::fs::symlink_metadata(&cursor).map_err(|_| invalid())?;
        if metadata.file_type().is_symlink() || !metadata.is_dir() { return Err(invalid()); }
        chain.push((cursor.clone(), metadata.dev(), metadata.ino()));
    }
    Ok(chain)
}

#[cfg(target_os = "macos")]
fn inspect_workbench_folder(path: &std::path::Path) -> Result<WorkbenchFolder, String> {
    use std::os::unix::fs::MetadataExt;
    let chain = workbench_folder_chain(path)?;
    let directory = std::fs::File::open(path).map_err(|_| "invalid_task_directory".to_string())?;
    let opened = directory.metadata().map_err(|_| "invalid_task_directory".to_string())?;
    let last = chain.last().ok_or_else(|| "invalid_task_directory".to_string())?;
    if !opened.is_dir() || (opened.dev(), opened.ino()) != (last.1, last.2) || workbench_folder_chain(path)? != chain {
        return Err("task_directory_changed".into());
    }
    Ok(WorkbenchFolder { path: path.into(), directory, chain })
}

#[cfg(target_os = "macos")]
fn launch_workbench_folder(folder: &WorkbenchFolder, launch: impl FnOnce(&std::path::Path) -> Result<(), String>) -> Result<(), String> {
    use std::os::unix::fs::MetadataExt;
    let current = workbench_folder_chain(&folder.path)?;
    let opened = folder.directory.metadata().map_err(|_| "task_directory_changed".to_string())?;
    let last = current.last().ok_or_else(|| "invalid_task_directory".to_string())?;
    if current != folder.chain || !opened.is_dir() || (opened.dev(), opened.ino()) != (last.1, last.2) {
        return Err("task_directory_changed".into());
    }
    // This protects the current inspection/launch boundary. The task detail
    // does not expose its original inode, and the OS launcher resolves a path.
    launch(&folder.path)
}

/// Only provider/action cross IPC; the operator-authenticated daemon owns every command.
#[tauri::command]
async fn open_cli_setup(provider: String, action: String) -> Result<(), String> {
    cli_setup::validate_request(&provider, &action)?;
    if cfg!(feature = "qa-webdriver") { return Err("cli_setup_disabled_in_qa".into()); }
    let body = serde_json::json!({ "provider": provider, "action": action }).to_string();
    let response = workbench_call("POST".into(), "/v1/llm/setup".into(), Some(body)).await?;
    let plan = cli_setup::parse_plan(&provider, &action, &response)?;
    tauri::async_runtime::spawn_blocking(move || cli_setup::open(plan)).await
        .map_err(|_| "open_cli_setup_failed".to_string())?
}

/// Only a task ID crosses the webview boundary; the existing operator-authenticated
/// daemon request supplies the directory. This never extends open_url's schemes.
#[tauri::command]
async fn open_workbench_folder(task_id: String) -> Result<(), String> {
    if task_id.len() != 8 || !task_id.bytes().all(|byte| byte.is_ascii_hexdigit()) {
        return Err("invalid_task_id".into());
    }
    #[cfg(target_os = "macos")]
    {
        let response = workbench_call("GET".into(), format!("/v1/workbench/task?id={task_id}"), None).await?;
        let path = workbench_folder_path(&task_id, &response)?;
        let folder = inspect_workbench_folder(&path)?;
        launch_workbench_folder(&folder, |path| {
            std::process::Command::new("/usr/bin/open").arg(path).status()
                .map_err(|_| "open_task_directory_failed".to_string())
                .and_then(|status| if status.success() { Ok(()) } else { Err("open_task_directory_failed".into()) })
        })
    }
    #[cfg(not(target_os = "macos"))]
    Err("open_workbench_folder_unsupported".into())
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
/// Open a URL with the system handler. Used for the macOS System Settings
/// deep link when the daemon reports it cannot read the owner's folders
/// (TCC). Allow-list the schemes: this is reachable from the webview.
fn is_local_preview_url(url: &str) -> bool {
    let Ok(parsed) = tauri::Url::parse(url) else { return false };
    matches!(parsed.scheme(), "http" | "https")
        && parsed.username().is_empty()
        && parsed.password().is_none()
        && matches!(parsed.host_str(), Some("localhost" | "127.0.0.1" | "[::1]"))
        && parsed.port().is_some()
}

#[tauri::command]
async fn open_url(url: String) -> Result<(), String> {
    // http 也放行(2026-10-05):网页里所有外部链接都走这里(external-links.js),CC 回复里的链接不全是 https。
    let ok = url.starts_with("https://") || url.starts_with("http://") || url.starts_with("x-apple.systempreferences:") || is_local_preview_url(&url);
    if !ok {
        return Err(format!("refusing to open url with scheme: {url}"));
    }
    // `open` via the OS launcher rather than the shell plugin's deprecated
    // `open` (which wants a new opener plugin + capability for one call).
    #[cfg(target_os = "macos")]
    {
        tokio::process::Command::new("open")
            .arg(&url)
            .status()
            .await
            .map_err(|e| format!("open failed: {e}"))
            .and_then(|st| if st.success() { Ok(()) } else { Err(format!("open exited {st}")) })
    }
    // Windows / Linux:以前直接报 macOS-only,链接在这两个平台上全哑。系统设置那种协议只在 macOS 有意义。
    #[cfg(not(target_os = "macos"))]
    {
        if url.starts_with("x-apple.systempreferences:") {
            return Err("system settings links are macOS-only".to_string());
        }
        // Windows:explorer 把 URL 交给默认浏览器(不经 cmd /c start,免得 & 被 shell 解释);
        // 打开成功也常返回非零退出码,所以只认「起得来」。
        #[cfg(target_os = "windows")]
        {
            std::process::Command::new("explorer")
                .arg(&url)
                .spawn()
                .map(|_| ())
                .map_err(|e| format!("open failed: {e}"))
        }
        #[cfg(not(target_os = "windows"))]
        {
            let mut command = tokio::process::Command::new("xdg-open");
            command.arg(&url);
            launch_url_with_initial_status(command).await
        }
    }
}

#[cfg(any(test, not(any(target_os = "macos", target_os = "windows"))))]
async fn launch_url_with_initial_status(mut command: tokio::process::Command) -> Result<(), String> {
    let mut child = command.spawn().map_err(|e| format!("open failed: {e}"))?;
    // xdg-open reports failed launches through its exit status, but a
    // successful .desktop handler need not fork and can stay running for the
    // browser's lifetime. Observe only the initial exit without blocking the
    // webview or treating a long-running handler as failure.
    match tokio::time::timeout(std::time::Duration::from_secs(1), child.wait()).await {
        Ok(result) => {
            let status = result.map_err(|e| format!("open wait failed: {e}"))?;
            if status.success() {
                Ok(())
            } else {
                Err(format!("open exited {status}"))
            }
        }
        Err(_) => {
            tauri::async_runtime::spawn(async move {
                let _ = child.wait().await;
            });
            Ok(())
        }
    }
}

// Desktop pet permission card (spec 2026-09-05 §6): the companion window
// resolves a pending tool permission the same way the WeChat "允许 <hash>"
// reply does — one shared `consume(hash, decision)` on the daemon side.
// POST /v1/permissions/resolve is **admin** tier (it IS the permission), so
// like agent_converse this reads the SEPARATE operatorTokenFilePath from
// <stateDir>/internal-api-info.json — see agent_converse's doc comment for
// the full security rationale. Doing it in Rust keeps that token out of the
// webview entirely; the page only ever names a hash and a decision.
#[tauri::command]
async fn pet_permission_resolve(hash: String, decision: String, reason: Option<String>, remember: Option<bool>) -> Result<Value, String> {
    use std::time::Duration;
    use tokio::time::timeout;

    // Reject anything that isn't one of the supported decisions before touching the
    // network: a typo must not reach the daemon as an unknown verb.
    if decision != "allow" && decision != "deny" && decision != "allow_task" {
        return Err(format!("invalid decision: {decision}"));
    }
    if hash.trim().is_empty() {
        return Err("missing permission hash".to_string());
    }

    let daemon = daemon_info::DaemonInfo::discover()?;
    let base_url = daemon.base_url.as_str();
    let token = daemon.operator_token;

    let url = format!("{base_url}/v1/permissions/resolve");
    // reqwest's `json` feature is off in this crate (Cargo.toml) — serialize
    // by hand, same as the other commands here.
    let mut request = serde_json::json!({ "hash": hash, "decision": decision, "reason": reason.unwrap_or_default() });
    if remember == Some(true) {
        request["remember"] = Value::Bool(true);
    }
    let payload = serde_json::to_string(&request)
        .map_err(|e| format!("failed to serialize request body: {e}"))?;

    // The route only flips an in-memory pending entry and returns; 10s is
    // generous. A person is watching a button — fail fast and let them retry.
    let result = timeout(Duration::from_secs(10), async {
        reqwest::Client::new()
            .post(&url)
            .header("x-cc-desktop-version", env!("CARGO_PKG_VERSION"))
            .header("Authorization", format!("Bearer {token}"))
            .header("Content-Type", "application/json")
            .body(payload)
            .send()
            .await
    })
    .await;

    let resp = match result {
        Ok(Ok(resp)) => resp,
        Ok(Err(e)) => return Err(format!("request error: {e}")),
        Err(_) => return Err("request timed out".to_string()),
    };

    let status = resp.status();
    let body_text = resp
        .text()
        .await
        .map_err(|e| format!("failed to read response body ({status}): {e}"))?;
    let body: Value = serde_json::from_str(&body_text)
        .map_err(|e| format!("invalid JSON response ({status}): {e}\n{body_text}"))?;
    if !status.is_success() {
        let err_msg = body
            .get("error")
            .and_then(|v| v.as_str())
            .map(|s| s.to_string())
            .unwrap_or_else(|| format!("HTTP {status}"));
        return Err(err_msg);
    }
    // `ok:false` is a real answer, not an error: the hash was already consumed
    // (WeChat got there first) or expired. The card re-syncs from the next poll.
    let ok = body.get("ok").and_then(|v| v.as_bool()).unwrap_or(false);
    if remember == Some(true) && ok {
        return Ok(body);
    }
    Ok(Value::Bool(ok))
}

#[tauri::command]
fn prepare_workbench_html_preview(
    html: String,
    webview: tauri::Webview,
    previews: State<'_, html_preview::HtmlPreviewStore>,
) -> Result<String, String> {
    if webview.label() != "main" { return Err("html_preview_main_only".into()); }
    let id = previews.prepare(html)?;
    Ok(html_preview::preview_url(&id, cfg!(windows)))
}

#[tauri::command]
fn prepare_workbench_site_preview(
    entry: String,
    files: Vec<html_preview::SiteFile>,
    webview: tauri::Webview,
    previews: State<'_, html_preview::HtmlPreviewStore>,
) -> Result<String, String> {
    if webview.label() != "main" { return Err("html_preview_main_only".into()); }
    let id = previews.prepare_site(entry, files)?;
    previews.url_for(&id, cfg!(windows))
}

#[tauri::command]
fn release_workbench_html_preview(
    id: String,
    webview: tauri::Webview,
    previews: State<'_, html_preview::HtmlPreviewStore>,
) -> Result<bool, String> {
    if webview.label() != "main" { return Err("html_preview_main_only".into()); }
    previews.release(&id)
}

fn html_preview_response(value: html_preview::PreviewResponse) -> tauri::http::Response<Vec<u8>> {
    let mut response = tauri::http::Response::builder()
        .status(value.status)
        .header("content-type", value.content_type)
        .header("content-security-policy", value.csp);
    for (name, header) in html_preview::PREVIEW_HEADERS {
        if name != "content-type" && name != "content-security-policy" { response = response.header(name, header); }
    }
    if value.cors {
        // Opaque sandbox documents send Origin:null for modules/fonts/fetch.
        // No credentials are accepted and CSP limits access to this bundle.
        response = response.header("access-control-allow-origin", "*");
    }
    // MIME and CSP sources are generated from validated constants/preview IDs.
    response.body(value.body).expect("validated preview response")
}

/// User-visible product name (docs/reference/product-naming.md). Display text
/// only — `productName` stays "wechat-cc" because it names the .app file,
/// updater artifacts and LaunchAgent paths; the bundle id is untouched too.
/// Pinned by apps/desktop/src/display-name.test.ts.
#[cfg(target_os = "macos")]
const DISPLAY_NAME: &str = "Tendhearth CC";

/// macOS default menu, except the About panel says "Tendhearth CC".
/// Tauri's `Menu::default` feeds `package_info().name` (= productName,
/// "wechat-cc") into the About panel; Hide/Quit/About item labels already come
/// from the localized bundle name (InfoPlist.strings), so only the panel's
/// metadata needs replacing. Only on macOS: on Windows/Linux setting a menu
/// would add a menu bar the app never had.
#[cfg(target_os = "macos")]
fn app_menu(app: &AppHandle) -> tauri::Result<tauri::menu::Menu<tauri::Wry>> {
    use tauri::menu::{AboutMetadata, Menu, MenuItemKind, PredefinedMenuItem};
    let menu = Menu::default(app)?;
    if let Some(MenuItemKind::Submenu(app_submenu)) = menu.items()?.into_iter().next() {
        let about = PredefinedMenuItem::about(
            app,
            None,
            Some(AboutMetadata {
                name: Some(DISPLAY_NAME.to_string()),
                version: Some(app.package_info().version.to_string()),
                ..Default::default()
            }),
        )?;
        app_submenu.remove_at(0)?;
        app_submenu.insert(&about, 0)?;
        // 屏幕顶上的小岛的开关也放一份在这里(「关于」和它后面那条分隔线之后):没绑微信账号的电脑打开主窗口只有安装向导,
        // 进不到「更多 › 实验」;主窗口关掉、只剩小岛时,点 Dock 图标再从这里也能关。默认关,勾按记下来的设置打。
        let island_item = tauri::menu::CheckMenuItem::with_id(app, island::MENU_ID, "屏幕顶上的小岛", true, island::status(app).enabled, None::<&str>)?;
        app_submenu.insert(&island_item, 2)?;
        app_submenu.insert(&PredefinedMenuItem::separator(app)?, 3)?;
    }
    Ok(menu)
}

pub fn run() {
    let context = tauri::generate_context!();
    #[cfg(feature = "qa-webdriver")]
    qa_webdriver::validate_process(&context.config().identifier).expect("embedded UI QA gate refused launch");
    let builder = tauri::Builder::default();
    #[cfg(feature = "qa-webdriver")]
    let builder = builder.plugin(tauri_plugin_wdio_webdriver::init_with_port(4199));
    #[cfg(all(feature = "qa-webdriver", target_os = "macos"))]
    let builder = builder.plugin(tauri::plugin::Builder::<tauri::Wry>::new("cc-motion-qa-native-observation")
        .setup(|app, _| { qa_webdriver::native::install(app); Ok(()) }).build());
    #[cfg(target_os = "macos")]
    let builder = builder.menu(app_menu);
    #[cfg(target_os = "macos")]
    let builder = builder.on_menu_event(|app, event| {
        if event.id().as_ref() != island::MENU_ID { return; }
        let app = app.clone();
        tauri::async_runtime::spawn(async move {
            // 以记下来的设置为准取反,不看菜单项自己翻过去的勾;做完再把勾打成真实的样子(没开成就还是不勾)。
            let wanted = !island::status(&app).enabled;
            if let Err(err) = island::set_enabled(&app, wanted).await { eprintln!("island: {err}"); }
            announce_island_status(&app);
        });
    });
    builder
        .manage(PendingNavigate(Mutex::new(main_navigation::NavigationInbox::default())))
        .manage(html_preview::HtmlPreviewStore::default())
        .register_uri_scheme_protocol("cc-preview", |context, request| {
            if context.webview_label() != "main" {
                return html_preview_response(html_preview::PreviewResponse::error(403, "Forbidden"));
            }
            let previews = context.app_handle().state::<html_preview::HtmlPreviewStore>();
            html_preview_response(previews.respond(
                request.method().as_str(), request.uri().path(), request.uri().query().is_some(), cfg!(windows),
            ))
        })
        // 每个 webview 只许在 app 自己的源 + 预览框之间导航(nav_guard.rs)
        .plugin(nav_guard::plugin())
        .plugin(tauri_plugin_shell::init())
        .plugin(tauri_plugin_notification::init())
        .plugin(tauri_plugin_updater::Builder::new().build())
        .plugin(tauri_plugin_process::init())
        .invoke_handler(tauri::generate_handler![
            wechat_cli_json,
            wechat_cli_json_via_file,
            wechat_cli_text,
            save_text_file,
            save_file,
            render_qr_svg,
            open_companion_window,
            close_companion_window,
            start_companion_drag,
            companion_motion_context,
            step_companion_motion,
            stop_companion_motion,
            move_companion_window,
            finish_companion_drag,
            resize_companion_window,
            reset_companion_position,
            island_status,
            island_set_enabled,
            island_layout,
            island_set_size,
            island_quota,
            show_main_window,
            take_pending_navigate,
            wechat_daemon_pid,
            notify_user,
            wechat_health_ping,
            wechat_health_version,
            open_url,
            pet_permission_resolve,
            agent_converse,
            reveal_reply_file,
            agent_speak,
            agent_transcribe,
            daemon_request,
            choose_workbench_folder,
            open_workbench_folder,
            open_cli_setup,
            prepare_workbench_html_preview,
            prepare_workbench_site_preview,
            release_workbench_html_preview
        ])
        .setup(|app| {
            #[cfg(target_os = "macos")]
            {
                let _ = NOTIFICATION_APP.set(app.handle().clone());
                unsafe { cc_install_notifications(); }
            }
            // 这台电脑上开着小岛就建出来(默认关;开关在主窗口「更多 › 实验」)。
            island::start(app.handle());
            Ok(())
        })
        .build(context)
        .expect("error while building wechat-cc desktop")
        .run(|app, event| {
            // On macOS, clicking the Dock icon (or opening the app again) emits
            // `Reopen`. The companion aquarium is always-on-top, so without an
            // explicit main-window focus it can look as though the dashboard
            // never opened. Keep the companion running, but bring the real app
            // window back whenever the user re-enters WeChat-cc.
            // 退出(Cmd+Q、更新后重启)不发浮窗的 CloseRequested;去抖还没到点的位置在这里补存。
            if matches!(event, tauri::RunEvent::ExitRequested { .. }) && !COMPANION_PLACING.load(Ordering::SeqCst) {
                if let Some(companion) = app.get_webview_window("companion") { remember_companion_placement(&companion); }
            }
            if matches!(event, tauri::RunEvent::Exit) { island::shutdown(); }
            #[cfg(target_os = "macos")]
            if matches!(event, tauri::RunEvent::Reopen { .. }) {
                if let Some(main) = app.get_webview_window("main") {
                    let _ = main.show();
                    let _ = main.set_focus();
                } else {
                    // 主窗口关了(= 销毁了),进程被小岛或桌宠吊着:点 Dock 图标要把主窗口建回来。
                    // 小岛自己没有「打开主窗口」的入口,没有这一段就只剩退出重开一条路。
                    let app = app.clone();
                    tauri::async_runtime::spawn(async move {
                        let pending = app.state::<PendingNavigate>();
                        let _ = show_main_window(app.clone(), None, None, pending).await;
                    });
                }
            }
        });
}

#[cfg(test)]
mod converse_reply_tests {
    use super::{reply_file_path, webview_converse_reply};
    use serde_json::Value;

    #[test]
    fn file_paths_never_reach_the_webview_and_map_back_through_tokens() {
        let body = serde_json::json!({
            "ok": true, "reply": "好了", "narration": ["先看看"],
            "attachments": [
                { "kind": "voice", "text": "晚安" },
                { "kind": "file", "name": "r.pdf", "path": "/tmp/r.pdf" },
                { "kind": "sticker", "label": "开心", "image": "data:image/png;base64,AA==" }
            ]
        });
        let out = webview_converse_reply(&body);
        assert!(!out.to_string().contains("/tmp/r.pdf"));
        assert_eq!(out["reply"], "好了");
        assert_eq!(out["narration"][0], "先看看");
        assert_eq!(out["attachments"][0]["kind"], "voice");
        let token = out["attachments"][1]["ref"].as_str().unwrap().to_string();
        assert_eq!(reply_file_path(&token).unwrap(), std::path::PathBuf::from("/tmp/r.pdf"));
        assert!(reply_file_path("rf999999").is_none());
    }

    #[test]
    fn old_daemon_body_without_extras_still_yields_the_reply_object() {
        let out = webview_converse_reply(&serde_json::json!({ "ok": true, "reply": "hi" }));
        assert_eq!(out, serde_json::json!({ "reply": "hi", "attachments": [], "narration": [] }));
    }

    #[test]
    fn reply_attribution_and_mixed_parts_pass_through_unchanged() {
        let body = serde_json::json!({
            "reply": "两家回复", "speaker": "agent", "provider": "codex",
            "model": "actual-model", "agentId": "agent-1",
            "replyParts": [
                { "speaker": "agent", "provider": "claude", "text": "第一家", "attachmentIndexes": [0], "narrationIndexes": [1] },
                { "speaker": "notice", "text": "通知" }
            ]
        });
        let out = webview_converse_reply(&body);
        for key in ["speaker", "provider", "replyParts", "model", "agentId"] {
            assert_eq!(out.get(key), body.get(key), "{key}");
        }
    }

    #[test]
    fn optional_attribution_fields_are_independent_and_never_defaulted() {
        let keys = ["speaker", "provider", "replyParts", "model", "agentId"];
        for present in keys {
            // Even an explicit null is a present daemon value, not a missing field.
            for value in [Value::Null, serde_json::json!({"future": [1, "raw"]})] {
                let mut body = serde_json::json!({"reply": "hi"});
                body[present] = value.clone();
                let out = webview_converse_reply(&body);
                assert_eq!(out.get(present), Some(&value), "{present}");
                for absent in keys.into_iter().filter(|key| *key != present) {
                    assert!(out.get(absent).is_none(), "unexpected default: {absent}");
                }
            }
        }
    }
}

#[cfg(test)]
mod workbench_proxy_tests {
    use super::{workbench_error_message, workbench_request_allowed};

    #[test]
    fn workbench_error_message_appends_reason_only_for_rewind_codes() {
        for (body, expected) in [
            (r#"{"error":"rewind_unavailable","reason":"no_checkpoint"}"#, "rewind_unavailable:no_checkpoint"),
            (r#"{"error":"rewind_noop"}"#, "rewind_noop"),
            // 非回退的码哪怕带了 reason 也原样:前端按整串比对
            (r#"{"error":"workbench_busy","reason":"x"}"#, "workbench_busy"),
            (r#"{"error":"unattended_ack_required","reason":"y"}"#, "unattended_ack_required"),
            (r#"{"error":"attachment_limit"}"#, "attachment_limit"),
            ("not json", "HTTP 500 Internal Server Error"),
        ] {
            assert_eq!(workbench_error_message(body, "500 Internal Server Error"), expected, "{body}");
        }
    }
    static ENVIRONMENT_LOCK: std::sync::Mutex<()> = std::sync::Mutex::new(());

    #[test]
    fn isolated_workbench_state_is_debug_only_and_leaves_shared_state_unchanged() {
        let _guard = ENVIRONMENT_LOCK.lock().unwrap();
        // Exercise the actual command's discovery path using nonexistent,
        // unique directories: this must never contact a real daemon.
        let root = std::env::temp_dir().join(format!(
            "wechat-workbench-state-test-{}-{}",
            std::process::id(),
            std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_nanos()
        ));
        let shared = root.join("shared");
        let isolated = root.join("isolated");
        let previous_shared = std::env::var_os("WECHAT_STATE_DIR");
        let previous_workbench = std::env::var_os("WECHAT_CC_WORKBENCH_STATE_DIR");
        let runtime = tokio::runtime::Builder::new_current_thread().enable_all().build().unwrap();

        std::env::set_var("WECHAT_STATE_DIR", &shared);
        std::env::set_var("WECHAT_CC_WORKBENCH_STATE_DIR", &isolated);
        let override_result = runtime.block_on(super::workbench_call("GET".into(), "/v1/workbench".into(), None));
        let shared_after_request = std::env::var_os("WECHAT_STATE_DIR");
        std::env::set_var("WECHAT_CC_WORKBENCH_STATE_DIR", "");
        let empty_result = runtime.block_on(super::workbench_call("GET".into(), "/v1/workbench".into(), None));
        std::env::remove_var("WECHAT_CC_WORKBENCH_STATE_DIR");
        let absent_result = runtime.block_on(super::workbench_call("GET".into(), "/v1/workbench".into(), None));

        // Restore process state before assertions, including when one fails.
        for (key, previous) in [
            ("WECHAT_STATE_DIR", previous_shared),
            ("WECHAT_CC_WORKBENCH_STATE_DIR", previous_workbench),
        ] {
            match previous {
                Some(value) => std::env::set_var(key, value),
                None => std::env::remove_var(key),
            }
        }
        let selected = if cfg!(debug_assertions) { &isolated } else { &shared };
        assert!(override_result.unwrap_err().starts_with(&format!(
            "read {}:", selected.join("internal-api-info.json").display()
        )));
        for result in [empty_result, absent_result] {
            assert!(result.unwrap_err().starts_with(&format!(
                "read {}:", shared.join("internal-api-info.json").display()
            )));
        }
        assert_eq!(shared_after_request, Some(shared.into_os_string()));
    }

    #[test]
    fn workbench_rejects_oversized_bodies_before_discovery() {
        let _guard = ENVIRONMENT_LOCK.lock().unwrap();
        let missing = std::env::temp_dir().join(format!("cc-oversized-body-{}-{}", std::process::id(), std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_nanos()));
        let previous: Vec<_> = ["WECHAT_STATE_DIR", "WECHAT_CC_WORKBENCH_STATE_DIR"].into_iter().map(|key| (key, std::env::var_os(key))).collect();
        for (key, _) in &previous { std::env::set_var(key, &missing); }
        let runtime = tokio::runtime::Builder::new_current_thread().enable_all().build().unwrap();
        let mut results = Vec::new();
        for (path, limit) in [
            ("/v1/workbench/continue", 128 * 1024),
            ("/v1/workbench/attachment?draft=owned", 12 * 1024 * 1024),
        ] {
            // Character count remains below the limit; UTF-8 bytes exceed it.
            let body = "é".repeat(limit / 2 + 1);
            let result = runtime.block_on(super::workbench_call("POST".into(), path.into(), Some(body)));
            results.push((path, result));
        }
        for (key, value) in previous { match value { Some(value) => std::env::set_var(key, value), None => std::env::remove_var(key) } }
        for (path, result) in results { assert_eq!(result.unwrap_err(), "request_body_too_large", "{path}"); }
    }

    #[test]
    fn workbench_body_limits_accept_exact_utf8_bytes_and_optional_empty_body() {
        for (path, limit) in [
            ("/v1/workbench/continue", 128 * 1024),
            ("/v1/workbench/attachment?draft=owned", 12 * 1024 * 1024),
        ] {
            let exact = "é".repeat(limit / 2);
            assert!(super::validate_workbench_body("POST", path, Some(&exact)).is_ok());
            assert_eq!(super::validate_workbench_body("POST", path, Some(&(exact + "x"))).unwrap_err(), "request_body_too_large");
            assert!(super::validate_workbench_body("POST", path, None).is_ok());
        }
    }

    #[test]
    fn generated_route_list_is_loaded() {
        let routes = super::workbench_routes();
        assert!(routes.len() >= 30, "generated/workbench-routes.json looks empty: {}", routes.len());
        assert!(routes.iter().all(|(method, route)| (method == "GET" || method == "POST") && route.starts_with("/v1/")));
        // 5c 要拿它跟 sidecar 比「App 是不是太老」(#471 评审)
        let file: serde_json::Value = serde_json::from_str(super::WORKBENCH_ROUTES_JSON).unwrap();
        assert!(file.get("version").and_then(serde_json::Value::as_u64).is_some_and(|v| v >= 1), "generated/workbench-routes.json needs a numeric version");
    }

    // 路径表不在这里照抄(架构终态 F5):正面的名单从生成物逐条读,改造前的原样名单由
    // scripts/route-registry.guard.test.ts 的 FORMER_OWNER_WORKSPACE 和 routes-snapshot 快照钉着。
    fn generated_keys(field: &str) -> Vec<(String, String)> {
        let file: serde_json::Value = serde_json::from_str(super::WORKBENCH_ROUTES_JSON).unwrap();
        file.get(field).and_then(serde_json::Value::as_array).unwrap().iter()
            .filter_map(serde_json::Value::as_str)
            .filter_map(|key| key.split_once(' ').map(|(m, p)| (m.to_owned(), p.to_owned())))
            .collect()
    }

    #[test]
    fn owner_workspace_check_accepts_the_generated_paths_and_refuses_everything_else() {
        let owner = generated_keys("ownerWorkspace");
        assert!(owner.len() >= 6, "generated ownerWorkspace looks empty: {}", owner.len());
        for (_, path) in &owner {
            for method in ["GET", "POST"] {
                assert!(super::owner_workspace_request_check(method, path).is_ok(), "{method} {path}");
            }
            assert!(super::owner_workspace_request_check("GET", &format!("{path}?x=1")).is_ok());
            assert_eq!(super::owner_workspace_request_check("DELETE", path).unwrap_err(), "daemon_request refuses method: DELETE");
        }
        for path in ["/v1/workbench", "/v1/customer-review/list", "/v1/llm/keys/..", "/v1/llm/keys/../../v1/companion/converse", "/v1/companion/converse", ""] {
            assert_eq!(super::owner_workspace_request_check("POST", path).unwrap_err(), format!("daemon_request refuses path: {path}"));
        }
    }

    #[test]
    fn daemon_request_picks_one_half_by_the_generated_tables_and_refuses_the_rest() {
        use super::{daemon_request_channel, DaemonChannel};
        for (method, path) in generated_keys("tauri") {
            assert!(matches!(daemon_request_channel(&method, &path), Ok(DaemonChannel::Workbench)), "{method} {path}");
        }
        for (method, path) in generated_keys("ownerWorkspace") {
            assert!(matches!(daemon_request_channel(&method, &path), Ok(DaemonChannel::OwnerWorkspace)), "{method} {path}");
        }
        for (method, path) in [("POST", "/v1/companion/converse"), ("GET", "/v1/health"), ("POST", "/v1/permissions/resolve"), ("GET", "/v1/workbench/../companion/presence"), ("DELETE", "/v1/llm/keys"), ("GET", "")] {
            assert_eq!(daemon_request_channel(method, path).err().unwrap(), format!("daemon_request refuses request: {method} {path}"));
        }
    }

    #[test]
    fn allows_only_the_exact_workbench_method_route_pairs() {
        let tauri = generated_keys("tauri");
        assert!(tauri.len() >= 30, "generated tauri list looks empty: {}", tauri.len());
        for (method, path) in &tauri {
            assert!(workbench_request_allowed(method, path), "expected {method} {path} to be allowed");
            assert!(workbench_request_allowed(method, &format!("{path}?id=A1B2C3D4&q=..")), "expected {method} {path}?… to be allowed");
        }
        for (method, path) in [
            ("POST", "/v1/workbench/entry-options"),
            ("GET", "/v1/workbench/create-entry"),
            ("POST", "/v1/workbench/entry-receipt"),
            ("GET", "/v1/workbench/entry-options/extra"),
            ("POST", "/v1/workbench/create-entry/extra"),
            ("GET", "/v1/workbench/entry-receipt/extra"),
            ("GET", "/v1/workbench/entry-options-extra"),
            ("POST", "/v1/workbench/create-entry-extra"),
            ("GET", "/v1/workbench/entry-receipt-extra"),
            ("GET", "/v1/workbench/entry-options/"),
            ("POST", "/v1/workbench/create-entry/"),
            ("GET", "/v1/workbench/entry-receipt/"),
            ("DELETE", "/v1/workbench/attachment"),
            ("GET", "/v1/workbench/discard-attachment"),
            ("POST", "/v1/workbench/attachment/extra"),
            ("GET", "/v1/workbench/attachment/"),
            ("POST", "/v1/workbench/discard-attachment/extra"),
            ("POST", "/v1/workbench"),
            ("GET", "/v1/workbench/create"),
            ("GET", "/v1/workbench/archive"),
            ("POST", "/v1/workbench/archive/extra"),
            ("GET", "/v1/workbench/import"),
            ("GET", "/v1/workbench/prepare-resume"),
            ("GET", "/v1/workbench/prepare-continuation"),
            ("POST", "/v1/workbench/prepare-continuation/extra"),
            ("POST", "/v1/workbench/import/extra"),
            ("GET", "/v1/workbench/task/extra"),
            ("POST", "/v1/workbench/rewind-preview"),
            // P3e-3:一件事上的动作改调 /v1/matter/*(同样只放精确的方法 + 路径)
            ("GET", "/v1/matter/create"),
            ("POST", "/v1/matter/create-receipt"),
            ("GET", "/v1/matter/stop"),
            ("POST", "/v1/matter/stop/extra"),
            ("POST", "/v1/matter/changes"),
            ("GET", "/v1/matter/rewind/"),
            ("DELETE", "/v1/matter/rewind"),
            ("POST", "/v1/matter/review-mark-extra"),
            ("GET", "/v1/workbench/review-comment"),
            ("GET", "/v1/workbench/review-comments-send"),
            ("GET", "/v1/workbench/review-hunk"),
            ("POST", "/v1/workbench/review-comment/extra"),
            ("POST", "/v1/workbench/review-comments"),
            ("POST", "/v1/workbench/review-hunk/"),
            ("POST", "/v1/workbench/review-hunks"),
            ("GET", "/v1/workbench/rewind"),
            ("GET", "/v1/workbench/rewind-resolve"),
            ("POST", "/v1/workbench/rewind/extra"),
            ("POST", "/v1/workbench/sessions"),
            ("POST", "/v1/workbench/models"),
            ("GET", "/v1/workbench/models/extra"),
            ("POST", "/v1/workbench/session"),
            ("GET", "/v1/workbench/session/extra"),
            ("POST", "/v1/workbench/attention"),
            ("GET", "/v1/workbench/input"),
            ("GET", "/v1/workbench/withdraw-input"),
            ("GET", "/v1/workbench/answer"),
            ("DELETE", "/v1/workbench/attention"),
            ("DELETE", "/v1/workbench/input"),
            ("DELETE", "/v1/workbench/withdraw-input"),
            ("DELETE", "/v1/workbench/answer"),
            ("GET", "/v1/workbench/attention/extra"),
            ("POST", "/v1/workbench/input/extra"),
            ("POST", "/v1/workbench/withdraw-input/extra"),
            ("POST", "/v1/workbench/answer/extra"),
            ("GET", "/v1/workbench/attention/"),
            ("POST", "/v1/workbench/input/"),
            ("POST", "/v1/workbench/withdraw-input/"),
            ("POST", "/v1/workbench/answer/"),
            ("GET", "/v1/workbench/../companion/presence"),
            ("DELETE", "/v1/workbench/task?id=A1B2C3D4"),
            ("GET", "/v1/customer-review"),
            ("POST", "/v1/connections"),
            ("POST", "/v1/cli/sessions"), ("GET", "/v1/cli/sessions/extra"), ("GET", "/v1/cli/event"), ("POST", "/v1/cli/permission"), ("GET", "/v1/cli/../connections"),
            ("GET", "/v1/cli/hooks/install"), ("POST", "/v1/cli/hooks"), ("POST", "/v1/cli/hooks/install/extra"), ("POST", "/v1/cli/hooks/../event"),
            ("GET", "/v1/phone/link"), ("POST", "/v1/phone/devices"), ("POST", "/v1/phone/link/extra"), ("GET", "/v1/phone/../connections"),
        ] {
            assert!(!workbench_request_allowed(method, path), "expected {method} {path} to be refused");
        }
    }
}
