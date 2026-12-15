//! 屏幕顶上的小岛:窗口放哪、鼠标算不算在上面(设计稿 docs/superpowers/specs/2026-12-14-island-design.md §5.2)。
//! 全是纯函数,不碰系统。坐标是 AppKit 的全局坐标:原点在主屏左下角,y 朝上,单位是点。

#![cfg_attr(not(target_os = "macos"), allow(dead_code))]

/// 一块屏幕在系统里的样子。和 `island_native.m` 的 `CCIslandScreen` 逐字段对应。
#[repr(C)]
#[derive(Clone, Copy, Debug, Default, PartialEq)]
pub(crate) struct ScreenMetrics {
    pub x: f64,
    pub y: f64,
    pub width: f64,
    pub height: f64,
    /// 顶部安全区;有刘海的屏 > 0。
    pub safe_top: f64,
    /// 刘海两侧那两块可用区域的宽;没有刘海 ⇒ 0。
    pub aux_left: f64,
    pub aux_right: f64,
    /// 屏幕顶到可用区域顶;菜单栏自动隐藏时是 0。
    pub menu_bar: f64,
    /// 系统状态栏厚度,菜单栏藏起来时拿它兜底。
    pub status_bar: f64,
}

/// 页面排版要知道的两样:刘海多宽(没有 ⇒ 0)、顶上那一条多高。
#[derive(Clone, Copy, Debug, PartialEq, serde::Serialize)]
pub(crate) struct Layout {
    pub notch_width: f64,
    pub bar_height: f64,
}

#[derive(Clone, Copy, Debug, PartialEq)]
pub(crate) struct Size {
    pub width: f64,
    pub height: f64,
}

#[derive(Clone, Copy, Debug, Default, PartialEq)]
pub(crate) struct Rect {
    pub x: f64,
    pub y: f64,
    pub width: f64,
    pub height: f64,
}

const BAR_MIN: f64 = 20.0;
const BAR_MAX: f64 = 80.0;
const BAR_FALLBACK: f64 = 24.0;
/// 页面算出来的大小再怎么错,窗口也不超过这么大。
pub(crate) const WIDTH_MAX: f64 = 900.0;
pub(crate) const HEIGHT_MAX: f64 = 700.0;
/// 平静时刘海每侧伸出的一段;和页面 `island-model.js` 的 `WING_CALM` 是同一个数,只用在页面还没报大小之前。
const WING_CALM: f64 = 30.0;

fn usable(v: f64) -> bool { v.is_finite() && v > 0.0 }

/// 刘海:左边缘离屏幕左边多远、多宽。三样都得像样才算有:顶部有安全区、两侧各有一块可用区域、中间还剩得下一段。
fn notch(m: &ScreenMetrics) -> Option<(f64, f64)> {
    if !(usable(m.safe_top) && usable(m.aux_left) && usable(m.aux_right) && usable(m.width)) { return None; }
    let width = m.width - m.aux_left - m.aux_right;
    (width >= 1.0).then_some((m.aux_left, width))
}

pub(crate) fn layout(m: &ScreenMetrics) -> Layout {
    let cut = notch(m);
    let bar = if cut.is_some() { m.safe_top }
        else if usable(m.menu_bar) { m.menu_bar }
        else if usable(m.status_bar) { m.status_bar }
        else { BAR_FALLBACK };
    Layout { notch_width: cut.map_or(0.0, |(_, width)| width.round()), bar_height: bar.round().clamp(BAR_MIN, BAR_MAX) }
}

/// 页面还没报大小之前窗口先是这么大(此时窗口还没显示)。
pub(crate) fn initial_size(layout: &Layout) -> Size {
    Size { width: layout.notch_width + 2.0 * WING_CALM, height: layout.bar_height }
}

/// 页面要的大小 → 真给的大小:取整,不小于 1,不超过上限,也不超过这块屏幕。读不懂的数当 1。
pub(crate) fn clamp_size(m: &ScreenMetrics, wanted: Size) -> Size {
    let fit = |v: f64, cap: f64, screen: f64| {
        let top = if usable(screen) { cap.min(screen.floor()).max(1.0) } else { cap };
        if v.is_finite() { v.round().clamp(1.0, top) } else { 1.0 }
    };
    Size { width: fit(wanted.width, WIDTH_MAX, m.width), height: fit(wanted.height, HEIGHT_MAX, m.height) }
}

/// 窗口的位置:贴着屏幕顶边;有刘海对着刘海的正中,没有就对着屏幕正中;不伸出屏幕左右。
pub(crate) fn frame(m: &ScreenMetrics, size: Size) -> Rect {
    let size = clamp_size(m, size);
    let center = match notch(m) {
        Some((left, width)) => m.x + left + width / 2.0,
        None => m.x + m.width / 2.0,
    };
    let leftmost = m.x;
    let rightmost = (m.x + m.width - size.width).max(leftmost);
    Rect {
        x: (center - size.width / 2.0).round().clamp(leftmost, rightmost),
        y: m.y + m.height - size.height,
        width: size.width,
        height: size.height,
    }
}

/// 鼠标在不在小岛上。在 ⇒ 它在窗口里的位置(左上角为原点、y 朝下,正好是页面的坐标)。
///
/// 上边缘和右边缘算在内:鼠标一路推到屏幕最顶上时,系统报的 y 正好等于屏幕的高,
/// 而「一下甩到顶」正是够小岛最顺手的动作;按半开区间算,那一下就落空了。
pub(crate) fn pointer_inside(frame: &Rect, x: f64, y: f64) -> Option<(f64, f64)> {
    if !(x.is_finite() && y.is_finite()) || frame.width <= 0.0 || frame.height <= 0.0 { return None; }
    let (right, top) = (frame.x + frame.width, frame.y + frame.height);
    (x >= frame.x && x <= right && y >= frame.y && y <= top).then(|| (x - frame.x, top - y))
}

#[cfg(test)]
mod tests {
    use super::*;

    // 14 寸 MacBook Pro 默认分辨率:1512×982,刘海两侧各 663.5,安全区 32。
    fn notched() -> ScreenMetrics {
        ScreenMetrics { x: 0.0, y: 0.0, width: 1512.0, height: 982.0, safe_top: 32.0, aux_left: 663.5, aux_right: 663.5, menu_bar: 32.0, status_bar: 24.0 }
    }
    // 接在右边的一块外接屏,没有刘海。
    fn plain() -> ScreenMetrics {
        ScreenMetrics { x: 1512.0, y: -98.0, width: 1920.0, height: 1080.0, safe_top: 0.0, aux_left: 0.0, aux_right: 0.0, menu_bar: 25.0, status_bar: 24.0 }
    }

    #[test]
    fn notch_screen_reports_notch_width_and_safe_area_height() {
        assert_eq!(layout(&notched()), Layout { notch_width: 185.0, bar_height: 32.0 });
    }

    #[test]
    fn plain_screen_has_no_notch_and_uses_menu_bar_height() {
        assert_eq!(layout(&plain()), Layout { notch_width: 0.0, bar_height: 25.0 });
    }

    #[test]
    fn hidden_menu_bar_falls_back_to_status_bar_then_default() {
        let mut m = plain();
        m.menu_bar = 0.0;
        assert_eq!(layout(&m).bar_height, 24.0);
        m.status_bar = 0.0;
        assert_eq!(layout(&m).bar_height, 24.0);
        m.status_bar = f64::NAN;
        assert_eq!(layout(&m).bar_height, 24.0);
    }

    #[test]
    fn half_reported_notch_counts_as_no_notch() {
        // 安全区有、两侧的区域没报(镜像显示、某些缩放模式):按没有刘海放,不猜。
        let mut m = notched();
        m.aux_right = 0.0;
        assert_eq!(layout(&m).notch_width, 0.0);
        assert_eq!(layout(&m).bar_height, 32.0);
        // 两侧加起来比屏幕还宽:数据不对,同样不认。
        let mut m = notched();
        m.aux_left = 800.0;
        m.aux_right = 800.0;
        assert_eq!(layout(&m).notch_width, 0.0);
    }

    #[test]
    fn absurd_bar_height_is_clamped() {
        let mut m = notched();
        m.safe_top = 400.0;
        assert_eq!(layout(&m).bar_height, 80.0);
        m.safe_top = 3.0;
        assert_eq!(layout(&m).bar_height, 20.0);
    }

    #[test]
    fn collapsed_window_hugs_the_top_and_centers_on_the_notch() {
        let m = notched();
        let size = Size { width: 185.0 + 2.0 * 68.0, height: 32.0 };
        assert_eq!(frame(&m, size), Rect { x: 596.0, y: 950.0, width: 321.0, height: 32.0 });
        // 窗口正中就是刘海正中(取整以内)
        let f = frame(&m, size);
        assert!((f.x + f.width / 2.0 - 756.0).abs() <= 0.5);
    }

    #[test]
    fn expanded_window_keeps_the_same_center_and_top_edge() {
        let m = notched();
        let f = frame(&m, Size { width: 420.0, height: 32.0 + 240.0 });
        assert_eq!(f, Rect { x: 546.0, y: 982.0 - 272.0, width: 420.0, height: 272.0 });
        assert_eq!(f.y + f.height, 982.0);
    }

    #[test]
    fn plain_screen_centers_on_the_screen_in_its_own_coordinates() {
        let m = plain();
        let f = frame(&m, initial_size(&layout(&m)));
        assert_eq!(f, Rect { x: 1512.0 + 960.0 - 30.0, y: -98.0 + 1080.0 - 25.0, width: 60.0, height: 25.0 });
    }

    #[test]
    fn off_center_notch_never_pushes_the_window_off_screen() {
        // 刘海贴着左边(造出来的极端数据):窗口顶到屏幕左边为止。
        let m = ScreenMetrics { aux_left: 10.0, aux_right: 1302.0, ..notched() };
        let f = frame(&m, Size { width: 420.0, height: 100.0 });
        assert_eq!(f.x, 0.0);
        let m = ScreenMetrics { aux_left: 1302.0, aux_right: 10.0, ..notched() };
        let f = frame(&m, Size { width: 420.0, height: 100.0 });
        assert_eq!(f.x + f.width, 1512.0);
    }

    #[test]
    fn requested_size_is_rounded_and_bounded() {
        let m = notched();
        assert_eq!(clamp_size(&m, Size { width: 335.6, height: 31.5 }), Size { width: 336.0, height: 32.0 });
        assert_eq!(clamp_size(&m, Size { width: 0.0, height: -40.0 }), Size { width: 1.0, height: 1.0 });
        assert_eq!(clamp_size(&m, Size { width: 1e9, height: 1e9 }), Size { width: WIDTH_MAX, height: HEIGHT_MAX });
        assert_eq!(clamp_size(&m, Size { width: f64::NAN, height: f64::INFINITY }), Size { width: 1.0, height: 1.0 });
        // 屏幕比上限还小:不超过屏幕
        let small = ScreenMetrics { width: 640.0, height: 480.0, ..plain() };
        assert_eq!(clamp_size(&small, Size { width: 5000.0, height: 5000.0 }), Size { width: 640.0, height: 480.0 });
    }

    #[test]
    fn pointer_pushed_against_the_top_of_the_screen_counts_as_inside() {
        let f = frame(&notched(), Size { width: 321.0, height: 32.0 });
        // 甩到顶:y 正好等于屏幕的高
        assert_eq!(pointer_inside(&f, 756.0, 982.0), Some((160.0, 0.0)));
        // 窗口里的坐标是左上角为原点、y 朝下
        assert_eq!(pointer_inside(&f, 600.0, 960.0), Some((4.0, 22.0)));
        // 右边缘、下边缘也算在内
        assert_eq!(pointer_inside(&f, 596.0 + 321.0, 950.0), Some((321.0, 32.0)));
    }

    #[test]
    fn pointer_outside_the_window_is_not_inside() {
        let f = frame(&notched(), Size { width: 321.0, height: 32.0 });
        assert_eq!(pointer_inside(&f, 595.0, 970.0), None);
        assert_eq!(pointer_inside(&f, 918.0, 970.0), None);
        assert_eq!(pointer_inside(&f, 756.0, 949.0), None);
        assert_eq!(pointer_inside(&f, f64::NAN, 970.0), None);
        assert_eq!(pointer_inside(&Rect::default(), 0.0, 0.0), None);
    }

    #[test]
    fn list_row_under_the_pointer_stops_counting_once_the_window_collapses() {
        // 展开时鼠标停在列表的一行上;窗口收回去以后,同一个位置已经不在小岛上。
        let m = notched();
        let open = frame(&m, Size { width: 420.0, height: 272.0 });
        let shut = frame(&m, Size { width: 321.0, height: 32.0 });
        let (x, y) = (700.0, 982.0 - 70.0);
        assert!(pointer_inside(&open, x, y).is_some());
        assert_eq!(pointer_inside(&shut, x, y), None);
    }
}
