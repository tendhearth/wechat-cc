// QA-only observations of our own views. No event is posted and no pointer moves.
//
// Three labels can be read: `main`, `companion`, and `island` (屏幕顶上的小岛). Besides the frame and first-mouse policy
// read here, each receipt carries `appkit`: what AppKit says about that window's class, style mask, level, key state
// and screen (qa_webdriver_native.m). The island acceptance needs those to tell a non-activating panel from a plain window.
//
// One control lives here too: `cc-motion-qa-quit` asks the app to quit the way the menu's Quit item does, so the
// acceptance can check that quitting with the island open exits cleanly. It only ever targets this QA process.
use objc2_app_kit::{NSEvent, NSEventModifierFlags, NSEventType, NSView, NSWindow};
use objc2_foundation::{MainThreadMarker, NSPoint};
use serde::Deserialize;
use serde_json::{json, Value};
use std::ffi::{c_char, c_void};
use tauri::{AppHandle, Emitter, Listener, Manager};

/// The windows a QA page may ask about. Anything else is ignored without a receipt.
const READABLE: [&str; 3] = ["main", "companion", "island"];

extern "C" {
    fn cc_qa_window_facts(ns_window: *mut c_void, buffer: *mut c_char, capacity: usize) -> usize;
    fn cc_qa_quit();
}

#[derive(Clone, Deserialize)]
#[serde(deny_unknown_fields)]
struct Request { label: String, nonce: String }

fn receipt(app: &AppHandle, request: &Request, result: Result<Value, String>) {
    let payload = match result {
        Ok(native) => json!({ "label": request.label, "nonce": request.nonce, "ok": true, "native": native }),
        Err(error) => json!({ "label": request.label, "nonce": request.nonce, "ok": false, "error": error }),
    };
    let _ = app.emit("cc-motion-qa-native-read-result", payload);
}

/// AppKit's own account of the window, or null when it has nothing to say. Main thread only.
fn appkit_facts(ns_window: *mut c_void) -> Value {
    let mut buffer = vec![0u8; 64 * 1024];
    let written = unsafe { cc_qa_window_facts(ns_window, buffer.as_mut_ptr().cast::<c_char>(), buffer.len()) };
    serde_json::from_slice(&buffer[..written.min(buffer.len())]).unwrap_or(Value::Null)
}

fn snapshot(platform: tauri::webview::PlatformWebview) -> Result<Value, String> {
    let _thread = MainThreadMarker::new().ok_or("native observation requires main thread")?;
    // Tauri documents these live WKWebView/NSWindow pointers. WKWebView inherits
    // NSView; borrow only inside the main-thread with_webview callback.
    let view = unsafe { platform.inner().cast::<NSView>().as_ref() }.ok_or("native view is null")?;
    let window_pointer = platform.ns_window();
    let window = unsafe { window_pointer.cast::<NSWindow>().as_ref() }.ok_or("native window is null")?;
    let frame = window.frame();
    let probe = NSEvent::mouseEventWithType_location_modifierFlags_timestamp_windowNumber_context_eventNumber_clickCount_pressure(
        NSEventType::LeftMouseDown, NSPoint::new(0.0, 0.0), NSEventModifierFlags::empty(),
        0.0, window.windowNumber(), None, 0, 1, 1.0,
    ).ok_or("cannot construct first-mouse policy probe")?;
    Ok(json!({
        "coordinateSpace": "appkit-global-points-bottom-left",
        "frame": { "x": frame.origin.x, "y": frame.origin.y, "width": frame.size.width, "height": frame.size.height },
        "windowNumber": window.windowNumber(), "backingScale": window.backingScaleFactor(),
        "visible": window.isVisible(), "key": window.isKeyWindow(), "movable": window.isMovable(),
        "acceptsFirstMouse": view.acceptsFirstMouse(Some(&probe)),
        "appkit": appkit_facts(window_pointer),
    }))
}

pub(crate) fn install(app: &AppHandle) {
    let reader = app.clone();
    app.listen("cc-motion-qa-native-read", move |event| {
        let Ok(request) = serde_json::from_str::<Request>(event.payload()) else { return; };
        if !READABLE.contains(&request.label.as_str()) || request.nonce.is_empty() || request.nonce.len() > 128 { return; }
        let Some(window) = reader.get_webview_window(&request.label) else {
            receipt(&reader, &request, Err("requested QA window is not open".into())); return;
        };
        let callback_app = reader.clone();
        let callback_request = request.clone();
        if let Err(error) = window.with_webview(move |platform| receipt(&callback_app, &callback_request, snapshot(platform))) {
            receipt(&reader, &request, Err(error.to_string()));
        }
    });
    // Quit like the menu's Quit item (NSApp terminate:). The payload must be exactly this word, so a stray event cannot quit the app.
    app.listen("cc-motion-qa-quit", |event| {
        if serde_json::from_str::<String>(event.payload()).is_ok_and(|word| word == "quit-like-the-menu") { unsafe { cc_qa_quit(); } }
    });
}
