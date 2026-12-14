// 屏幕顶上的小岛:macOS 原生的那一小块(设计稿 docs/superpowers/specs/2026-12-14-island-design.md §5)。
//
// Tauri 的窗口是普通窗口:一点它,Tendhearth CC 就变成最前面的 app,正在打字的终端丢键盘。小岛不许这样,所以屏幕上
// 看到的那一块是这里另建的一个「不激活」的面板:点它不换前台 app,也不拿键盘。Tauri 建的那个窗口一直不显示,
// 只是网页在 Tauri 那边的户口;网页连同它外面那层视图搬进面板,收尾时再还回去。别的都很薄:读屏幕(有没有刘海、
// 顶上那一条多高)、放窗口、把鼠标位置和最前面的 app 报给 Rust(src/island.rs)。算不算「在小岛上」由 Rust 那边判。
// 这几样读的都是系统现成的状态,不需要辅助功能、屏幕录制之类的权限。
//
// 为什么不拿 Tauri 的窗口对象直接换成面板类(2026-12-14 以前的做法):被键值观察的对象已经套着一层观察用的子类,
// 套着那一层换类,对方日后注销观察时会出错,所以原来的代码见到那一层就不换。可是 Tauri 建的窗口从建出来起就被观察着:
// 那天在测试机上第一次开真窗口,主窗口的类是 NSKVONotifying_TaoWindow,被观察的有 backgroundColor、opaque、
// contentLayoutRect、titlebarAppearsTransparent 等十几项(系统自己的视图和 WebKit 都在看);小岛那个还没显示过的窗口,
// 把网页请出去以后那一层也还在。换类一次也没成,island_set_enabled 回的是「could not become a non-activating panel」。
// 自己建的面板从一开始就是面板,没有这回事;「不激活」这个样式也本来就该在建面板的时候给。
//
// 所有函数都可以从任何线程调:不在主线程就同步切过去。回调(cc_island_pointer 等)都在主线程上发。
#import <AppKit/AppKit.h>

// Rust 那一侧实现(src/island.rs)。
extern bool cc_island_pointer(double x, double y); // 鼠标此刻的位置(AppKit 全局坐标);返回它算不算在小岛上
extern void cc_island_frontmost_changed(const char *bundle_id);
extern void cc_island_screen_changed(void);

// 和 src/island_geometry.rs 的 ScreenMetrics 逐字段对应。
typedef struct {
    double x, y, width, height; // 屏幕在 AppKit 全局坐标里的位置(原点在主屏左下,y 朝上)
    double safe_top;            // 顶部安全区;有刘海的屏 > 0
    double aux_left, aux_right; // 刘海两侧那两块可用区域的宽;没有刘海 ⇒ 0
    double menu_bar;            // 屏幕顶到可用区域顶;菜单栏自动隐藏时是 0
    double status_bar;          // 系统状态栏厚度(菜单栏藏起来时拿它兜底)
} CCIslandScreen;

@interface CCIslandPanel : NSPanel
@end
@implementation CCIslandPanel
// v1 一律不拿键盘:小岛出现、展开、被点,正在打字的窗口都不受影响。
- (BOOL)canBecomeKeyWindow { return NO; }
- (BOOL)canBecomeMainWindow { return NO; }
// 小岛要盖在菜单栏上;系统默认会把窗口挪到菜单栏下面。
- (NSRect)constrainFrameRect:(NSRect)frameRect toScreen:(NSScreen *)screen { return frameRect; }
@end

static void cc_island_report_pointer(void);

// 鼠标进出、在上面移动:系统在 app 不在最前面、窗口不是键盘窗口时也照样送来(NSTrackingActiveAlways)。
// 网页自己的鼠标事件做不到这一点:WKWebView 只在键盘窗口里跟踪鼠标移动。
@interface CCIslandTracker : NSObject
@end
@implementation CCIslandTracker
- (void)mouseEntered:(NSEvent *)event { cc_island_report_pointer(); }
- (void)mouseExited:(NSEvent *)event { cc_island_report_pointer(); }
- (void)mouseMoved:(NSEvent *)event { cc_island_report_pointer(); }
@end

static NSWindow *islandWindow;        // 我们建的面板:屏幕上看到的那一块
static __weak NSWindow *islandHost;   // Tauri 建的那个窗口:不显示,收尾时把网页还给它
static CCIslandTracker *islandTracker;
static NSTrackingArea *islandTrackingArea;
static NSTimer *islandWatch;
static id islandFrontObserver;
static id islandScreenObserver;

static void cc_island_on_main(void (^block)(void)) {
    if (NSThread.isMainThread) block(); else dispatch_sync(dispatch_get_main_queue(), block);
}

// 把鼠标位置报给 Rust。它说「在上面」时开一个慢表盯着:窗口从鼠标底下缩走、切了桌面空间这些情形,系统不保证补一次
// 「离开」,靠这只表发现;不在上面时一只表都不跑。
static void cc_island_report_pointer(void) {
    NSWindow *window = islandWindow;
    if (!window) return;
    NSPoint at = NSEvent.mouseLocation;
    BOOL inside = cc_island_pointer(at.x, at.y);
    if (inside && !islandWatch) {
        islandWatch = [NSTimer timerWithTimeInterval:0.25 repeats:YES block:^(__unused NSTimer *timer) { cc_island_report_pointer(); }];
        islandWatch.tolerance = 0.05;
        [NSRunLoop.mainRunLoop addTimer:islandWatch forMode:NSRunLoopCommonModes];
    } else if (!inside && islandWatch) {
        [islandWatch invalidate];
        islandWatch = nil;
    }
}

// 有刘海的内建屏开着就用它,否则用主屏。
static NSScreen *cc_island_pick_screen(void) {
    if (@available(macOS 12.0, *)) {
        for (NSScreen *screen in NSScreen.screens) if (screen.safeAreaInsets.top > 0) return screen;
    }
    return NSScreen.screens.firstObject;
}

bool cc_island_screen(CCIslandScreen *out) {
    if (!out) return false;
    __block bool ok = false;
    cc_island_on_main(^{
        NSScreen *screen = cc_island_pick_screen();
        if (!screen) return;
        NSRect frame = screen.frame, visible = screen.visibleFrame;
        CCIslandScreen metrics = { frame.origin.x, frame.origin.y, frame.size.width, frame.size.height, 0, 0, 0,
            NSMaxY(frame) - NSMaxY(visible), NSStatusBar.systemStatusBar.thickness };
        if (@available(macOS 12.0, *)) {
            metrics.safe_top = screen.safeAreaInsets.top;
            metrics.aux_left = screen.auxiliaryTopLeftArea.size.width;
            metrics.aux_right = screen.auxiliaryTopRightArea.size.width;
        }
        *out = metrics;
        ok = true;
    });
    return ok;
}

// 调之前 Rust 已经记下新的位置;放好以后立刻重报一次鼠标(窗口变了大小,鼠标没动也可能已经不在上面)。
void cc_island_set_frame(double x, double y, double width, double height) {
    cc_island_on_main(^{
        NSWindow *window = islandWindow;
        if (!window) return;
        [window setFrame:NSMakeRect(x, y, width, height) display:YES];
        cc_island_report_pointer();
    });
}

void cc_island_show(void) {
    // orderFrontRegardless:只把窗口放到前面,不激活 app、不要键盘。
    cc_island_on_main(^{
        [islandWindow orderFrontRegardless];
        cc_island_report_pointer();
    });
}

// 最前面的 app 的包名写进 buffer(UTF-8,带结尾的 0);返回写了多少字节,不知道是谁 ⇒ 0。
size_t cc_island_frontmost(char *buffer, size_t capacity) {
    if (!buffer || capacity == 0) return 0;
    __block size_t written = 0;
    cc_island_on_main(^{
        const char *bundle = NSWorkspace.sharedWorkspace.frontmostApplication.bundleIdentifier.UTF8String;
        if (!bundle) return;
        size_t length = strlen(bundle);
        if (length >= capacity) return;
        memcpy(buffer, bundle, length + 1);
        written = length;
    });
    return written;
}

static void cc_island_stop_watching(void) {
    [islandWatch invalidate];
    islandWatch = nil;
    NSWindow *window = islandWindow;
    if (window && islandTrackingArea) [window.contentView removeTrackingArea:islandTrackingArea];
    islandTrackingArea = nil;
    islandTracker = nil;
    if (islandFrontObserver) [NSWorkspace.sharedWorkspace.notificationCenter removeObserver:islandFrontObserver];
    if (islandScreenObserver) [NSNotificationCenter.defaultCenter removeObserver:islandScreenObserver];
    islandFrontObserver = nil;
    islandScreenObserver = nil;
}

// 建一个不激活的面板,把 Tauri 建好的那个窗口里的网页搬进去,并开始听鼠标、最前面的 app、屏幕变化。面板此时还没显示。
bool cc_island_adopt(void *ns_window) {
    if (!ns_window) return false;
    __block bool ok = false;
    cc_island_on_main(^{
        NSWindow *host = (__bridge NSWindow *)ns_window;
        if (![host isKindOfClass:NSWindow.class] || islandWindow) return;
        NSView *content = host.contentView;
        if (!content) {
            NSLog(@"island: the window Tauri built has no content view to move into the panel");
            return;
        }
        // 「不激活」这个样式只对面板有效,而且要建的时候就给。大小先和 Tauri 的窗口一样,搬过来的内容不用变形。
        CCIslandPanel *panel = [[CCIslandPanel alloc] initWithContentRect:host.frame
            styleMask:NSWindowStyleMaskBorderless | NSWindowStyleMaskNonactivatingPanel backing:NSBackingStoreBuffered defer:NO];
        panel.releasedWhenClosed = NO;
        panel.title = host.title;
        // 页面自己画那块黑底圆角,窗口本身是透明的。
        panel.opaque = NO;
        panel.backgroundColor = NSColor.clearColor;
        panel.floatingPanel = YES;
        panel.becomesKeyOnlyIfNeeded = YES;
        panel.hidesOnDeactivate = NO;
        // 菜单栏之上(刘海两侧就是菜单栏),系统自己的弹出菜单之下。
        panel.level = NSMainMenuWindowLevel + 2;
        panel.collectionBehavior = NSWindowCollectionBehaviorCanJoinAllSpaces | NSWindowCollectionBehaviorStationary
            | NSWindowCollectionBehaviorFullScreenAuxiliary | NSWindowCollectionBehaviorIgnoresCycle;
        panel.hasShadow = NO;
        panel.movable = NO;
        panel.movableByWindowBackground = NO;
        panel.excludedFromWindowsMenu = YES;
        panel.animationBehavior = NSWindowAnimationBehaviorNone;
        // 网页连同它外面那层视图搬进面板;Tauri 的窗口留一个空视图,一直不显示。
        host.contentView = [[NSView alloc] initWithFrame:NSZeroRect];
        panel.contentView = content;
        NSWindow *window = panel;
        islandHost = host;
        islandWindow = window;

        islandTracker = [CCIslandTracker new];
        islandTrackingArea = [[NSTrackingArea alloc] initWithRect:NSZeroRect
            options:NSTrackingMouseEnteredAndExited | NSTrackingMouseMoved | NSTrackingActiveAlways | NSTrackingInVisibleRect
            owner:islandTracker userInfo:nil];
        [window.contentView addTrackingArea:islandTrackingArea];
        islandFrontObserver = [NSWorkspace.sharedWorkspace.notificationCenter
            addObserverForName:NSWorkspaceDidActivateApplicationNotification object:nil queue:NSOperationQueue.mainQueue
            usingBlock:^(NSNotification *note) {
                NSRunningApplication *app = note.userInfo[NSWorkspaceApplicationKey];
                cc_island_frontmost_changed([app isKindOfClass:NSRunningApplication.class] ? app.bundleIdentifier.UTF8String : NULL);
            }];
        islandScreenObserver = [NSNotificationCenter.defaultCenter
            addObserverForName:NSApplicationDidChangeScreenParametersNotification object:nil queue:NSOperationQueue.mainQueue
            usingBlock:^(__unused NSNotification *note) { cc_island_screen_changed(); }];
        ok = true;
    });
    return ok;
}

// 关窗口之前调:停掉表和监听,把网页还给 Tauri 的那个窗口(它自己的收尾才会照常跑),关掉面板。
void cc_island_release(void) {
    cc_island_on_main(^{
        cc_island_stop_watching();
        NSWindow *panel = islandWindow;
        NSWindow *host = islandHost;
        if (panel) {
            NSView *content = panel.contentView;
            panel.contentView = [[NSView alloc] initWithFrame:NSZeroRect];
            if (host && content) host.contentView = content;
            [panel close];
        }
        islandWindow = nil;
        islandHost = nil;
    });
}
