// QA-only (Cargo feature `qa-webdriver`: debug builds of the isolated QA app on the dedicated test machine).
// What AppKit says about one of our own windows, as JSON, for src/qa_webdriver_native.rs.
//
// Reading is all this does to a window: no event is posted, the pointer is not moved, no window is changed.
// The one control is cc_qa_quit, which asks our own app to quit the way the menu's Quit item does.
// build.rs compiles this file only when the feature is on; a normal build has none of it.
#import <AppKit/AppKit.h>
#import <objc/runtime.h>
#include <string.h>
#include <unistd.h>

static NSNumber *cc_qa_bool(BOOL value) { return value ? @YES : @NO; }
static id cc_qa_or_null(id value) { return value ?: NSNull.null; }

static NSDictionary *cc_qa_rect(NSRect rect) {
    return @{ @"x": @(rect.origin.x), @"y": @(rect.origin.y), @"width": @(rect.size.width), @"height": @(rect.size.height) };
}

static NSDictionary *cc_qa_screen(NSScreen *screen) {
    NSMutableDictionary *out = [NSMutableDictionary dictionary];
    out[@"frame"] = cc_qa_rect(screen.frame);
    out[@"visibleFrame"] = cc_qa_rect(screen.visibleFrame);
    out[@"backingScale"] = @(screen.backingScaleFactor);
    out[@"first"] = cc_qa_bool([screen isEqual:NSScreen.screens.firstObject]);
    if (@available(macOS 12.0, *)) {
        out[@"safeTop"] = @(screen.safeAreaInsets.top);
        out[@"auxLeft"] = @(screen.auxiliaryTopLeftArea.size.width);
        out[@"auxRight"] = @(screen.auxiliaryTopRightArea.size.width);
    }
    return out;
}

// One line per window of this app, so a caller can see what else is open (and that a closed window is really gone).
static NSDictionary *cc_qa_brief(NSWindow *window) {
    return @{
        @"number": @(window.windowNumber),
        @"class": NSStringFromClass(object_getClass(window)),
        @"isPanel": cc_qa_bool([window isKindOfClass:NSPanel.class]),
        @"visible": cc_qa_bool(window.isVisible),
        @"key": cc_qa_bool(window.isKeyWindow),
        @"main": cc_qa_bool(window.isMainWindow),
        @"level": @(window.level),
        @"title": cc_qa_or_null(window.title),
        @"frame": cc_qa_rect(window.frame),
    };
}

static NSDictionary *cc_qa_app(void) {
    NSApplication *app = NSApp;
    NSMutableArray *windows = [NSMutableArray array];
    for (NSWindow *window in app.windows) {
        if (windows.count >= 40) break;
        [windows addObject:cc_qa_brief(window)];
    }
    NSWindow *key = app.keyWindow, *main = app.mainWindow;
    NSRunningApplication *front = NSWorkspace.sharedWorkspace.frontmostApplication;
    return @{
        @"active": cc_qa_bool(app.isActive),
        @"hidden": cc_qa_bool(app.isHidden),
        @"activationPolicy": @(app.activationPolicy),
        @"keyWindowNumber": cc_qa_or_null(key ? @(key.windowNumber) : nil),
        @"mainWindowNumber": cc_qa_or_null(main ? @(main.windowNumber) : nil),
        @"frontmostBundle": cc_qa_or_null(front.bundleIdentifier),
        @"frontmostIsSelf": cc_qa_bool(front != nil && front.processIdentifier == getpid()),
        @"windowCount": @(app.windows.count),
        @"windows": windows,
    };
}

// Which key paths of this window are key-value observed right now. AppKit's own views and WebKit observe the windows
// Tauri builds (background, title bar, content layout), so those windows carry the system-made observing subclass
// and their class cannot be swapped for another one, which is why the island is a panel of its own.
static NSArray *cc_qa_observed_key_paths(NSWindow *window) {
    void *info = window.observationInfo;
    if (!info) return @[];
    NSString *text = [(__bridge id)info description];
    NSRegularExpression *pattern = [NSRegularExpression regularExpressionWithPattern:@"Key path: ([^,>\\s]+)" options:0 error:NULL];
    NSMutableArray *paths = [NSMutableArray array];
    for (NSTextCheckingResult *match in [pattern matchesInString:text options:0 range:NSMakeRange(0, text.length)]) {
        if (paths.count >= 32) break;
        [paths addObject:[text substringWithRange:[match rangeAtIndex:1]]];
    }
    return paths;
}

// Some colours (patterns) have no alpha to read and raise instead; that must not cost the rest of the facts.
static id cc_qa_background_alpha(NSWindow *window) {
    @try {
        NSColor *colour = window.backgroundColor;
        return colour ? @(colour.alphaComponent) : (id)NSNull.null;
    } @catch (NSException *exception) {
        return NSNull.null;
    }
}

static NSDictionary *cc_qa_facts(NSWindow *window) {
    NSMutableArray *chain = [NSMutableArray array];
    for (Class c = object_getClass(window); c; c = class_getSuperclass(c)) [chain addObject:NSStringFromClass(c)];
    NSWindowStyleMask style = window.styleMask;
    NSWindowCollectionBehavior behavior = window.collectionBehavior;
    NSRect frame = window.frame;
    NSMutableDictionary *out = [NSMutableDictionary dictionary];
    out[@"classChain"] = chain;
    out[@"isPanel"] = cc_qa_bool([window isKindOfClass:NSPanel.class]);
    out[@"declaredClass"] = NSStringFromClass([window class]);
    out[@"keyValueObserved"] = cc_qa_bool(object_getClass(window) != [window class]);
    out[@"observedKeyPaths"] = cc_qa_observed_key_paths(window);
    out[@"panelSizeMatchesWindow"] = cc_qa_bool(class_getInstanceSize(NSPanel.class) == class_getInstanceSize(NSWindow.class));
    out[@"styleMask"] = @((unsigned long long)style);
    out[@"nonactivatingPanel"] = cc_qa_bool((style & NSWindowStyleMaskNonactivatingPanel) != 0);
    out[@"borderless"] = cc_qa_bool((style & NSWindowStyleMaskTitled) == 0);
    out[@"canBecomeKey"] = cc_qa_bool(window.canBecomeKeyWindow);
    out[@"canBecomeMain"] = cc_qa_bool(window.canBecomeMainWindow);
    out[@"key"] = cc_qa_bool(window.isKeyWindow);
    out[@"main"] = cc_qa_bool(window.isMainWindow);
    out[@"level"] = @(window.level);
    out[@"levels"] = @{ @"normal": @(NSNormalWindowLevel), @"floating": @(NSFloatingWindowLevel), @"mainMenu": @(NSMainMenuWindowLevel),
        @"status": @(NSStatusWindowLevel), @"popUpMenu": @(NSPopUpMenuWindowLevel), @"screenSaver": @(NSScreenSaverWindowLevel) };
    out[@"visible"] = cc_qa_bool(window.isVisible);
    out[@"occlusionVisible"] = cc_qa_bool((window.occlusionState & NSWindowOcclusionStateVisible) != 0);
    out[@"onActiveSpace"] = cc_qa_bool(window.isOnActiveSpace);
    out[@"windowNumber"] = @(window.windowNumber);
    out[@"frame"] = cc_qa_rect(frame);
    out[@"screen"] = cc_qa_or_null(window.screen ? cc_qa_screen(window.screen) : nil);
    out[@"screenCount"] = @(NSScreen.screens.count);
    out[@"statusBarThickness"] = @(NSStatusBar.systemStatusBar.thickness);
    out[@"collectionBehavior"] = @((unsigned long long)behavior);
    out[@"canJoinAllSpaces"] = cc_qa_bool((behavior & NSWindowCollectionBehaviorCanJoinAllSpaces) != 0);
    out[@"stationary"] = cc_qa_bool((behavior & NSWindowCollectionBehaviorStationary) != 0);
    out[@"fullScreenAuxiliary"] = cc_qa_bool((behavior & NSWindowCollectionBehaviorFullScreenAuxiliary) != 0);
    out[@"ignoresCycle"] = cc_qa_bool((behavior & NSWindowCollectionBehaviorIgnoresCycle) != 0);
    out[@"hidesOnDeactivate"] = cc_qa_bool(window.hidesOnDeactivate);
    out[@"hasShadow"] = cc_qa_bool(window.hasShadow);
    out[@"opaque"] = cc_qa_bool(window.isOpaque);
    // 0 for a window whose page draws its own shape on a clear background.
    out[@"backgroundAlpha"] = cc_qa_background_alpha(window);
    out[@"contentViewClass"] = cc_qa_or_null(window.contentView ? NSStringFromClass(object_getClass(window.contentView)) : nil);
    out[@"movable"] = cc_qa_bool(window.isMovable);
    out[@"ignoresMouseEvents"] = cc_qa_bool(window.ignoresMouseEvents);
    out[@"alpha"] = @(window.alphaValue);
    out[@"excludedFromWindowsMenu"] = cc_qa_bool(window.isExcludedFromWindowsMenu);
    out[@"trackingAreas"] = @(window.contentView.trackingAreas.count);
    if ([window isKindOfClass:NSPanel.class]) {
        NSPanel *panel = (NSPanel *)window;
        out[@"floatingPanel"] = cc_qa_bool(panel.isFloatingPanel);
        out[@"becomesKeyOnlyIfNeeded"] = cc_qa_bool(panel.becomesKeyOnlyIfNeeded);
    }
    // Whether this macOS has the private setter for "a click here does not activate the app". The island does not call it:
    // its panel is created with the non-activating style. Kept as a fact about the system.
    out[@"hasPreventsActivationSetter"] = cc_qa_bool([window respondsToSelector:NSSelectorFromString(@"_setPreventsActivation:")]);
    // The topmost window (of any app) at this window's centre, as the window server orders them. On a locked console
    // that is the lock screen, so a caller can only use it when the console is unlocked.
    NSPoint centre = NSMakePoint(NSMidX(frame), NSMidY(frame));
    NSInteger top = [NSWindow windowNumberAtPoint:centre belowWindowWithWindowNumber:0];
    out[@"topmostAtCentre"] = @{ @"windowNumber": @(top), @"isSelf": cc_qa_bool(top == window.windowNumber) };
    // Where the pointer is. Reading it needs no permission and moves nothing.
    NSPoint pointer = NSEvent.mouseLocation;
    out[@"pointer"] = @{ @"x": @(pointer.x), @"y": @(pointer.y), @"insideFrame": cc_qa_bool(NSPointInRect(pointer, frame)) };
    out[@"app"] = cc_qa_app();
    return out;
}

static size_t cc_qa_write(NSDictionary *facts, char *buffer, size_t capacity) {
    if (![NSJSONSerialization isValidJSONObject:facts]) return 0;
    NSData *json = [NSJSONSerialization dataWithJSONObject:facts options:0 error:NULL];
    if (!json || json.length >= capacity) return 0;
    memcpy(buffer, json.bytes, json.length);
    buffer[json.length] = 0;
    return json.length;
}

// Writes the facts as UTF-8 JSON (with a trailing 0) and returns the byte count; 0 when there is nothing to say.
// Main thread only: the caller is Tauri's with_webview callback.
size_t cc_qa_window_facts(void *ns_window, char *buffer, size_t capacity) {
    if (!ns_window || !buffer || capacity == 0 || !NSThread.isMainThread) return 0;
    @try {
        NSWindow *window = (__bridge NSWindow *)ns_window;
        if (![window isKindOfClass:NSWindow.class]) return 0;
        return cc_qa_write(cc_qa_facts(window), buffer, capacity);
    } @catch (NSException *exception) {
        return cc_qa_write(@{ @"error": exception.reason ?: @"AppKit raised an exception" }, buffer, capacity);
    }
}

// The menu's Quit item sends terminate: to the app; this does the same, from the next turn of the main run loop.
void cc_qa_quit(void) {
    dispatch_async(dispatch_get_main_queue(), ^{ [NSApp terminate:nil]; });
}
