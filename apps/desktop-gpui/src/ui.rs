//! Shared building blocks for matching the Electron renderer (see UI_PLAYBOOK.md).
#![allow(dead_code)]

use std::{
    collections::HashMap,
    sync::{Arc, Mutex, OnceLock},
    time::{Duration, Instant},
};

use gpui::{
    Animation, AnimationExt as _, AnyElement, App, BoxShadow, Div, ElementId, Hsla, IntoElement,
    Pixels, Point, RenderImage, ScrollHandle, Size, Styled, WeakEntity, div, ease_in_out,
    linear_color_stop, linear_gradient, point, prelude::*, px,
};
use image::{Frame, RgbaImage};
use smallvec::SmallVec;

use crate::theme;
use gpui::IsZero as _;

fn black(alpha: f32) -> Hsla {
    gpui::hsla(0., 0., 0., alpha)
}

/// Tailwind `shadow-sm`.
pub fn shadow_sm() -> Vec<BoxShadow> {
    vec![BoxShadow { color: black(0.05), offset: point(px(0.), px(1.)), blur_radius: px(2.), spread_radius: px(0.) }]
}

/// Tailwind `shadow-md`.
pub fn shadow_md() -> Vec<BoxShadow> {
    vec![
        BoxShadow { color: black(0.1), offset: point(px(0.), px(4.)), blur_radius: px(6.), spread_radius: px(-1.) },
        BoxShadow { color: black(0.1), offset: point(px(0.), px(2.)), blur_radius: px(4.), spread_radius: px(-2.) },
    ]
}

/// Tailwind `shadow-lg`.
pub fn shadow_lg() -> Vec<BoxShadow> {
    vec![
        BoxShadow { color: black(0.1), offset: point(px(0.), px(10.)), blur_radius: px(15.), spread_radius: px(-3.) },
        BoxShadow { color: black(0.1), offset: point(px(0.), px(4.)), blur_radius: px(6.), spread_radius: px(-4.) },
    ]
}

/// Tailwind `shadow-2xl`.
pub fn shadow_2xl() -> Vec<BoxShadow> {
    vec![BoxShadow { color: black(0.25), offset: point(px(0.), px(25.)), blur_radius: px(50.), spread_radius: px(-12.) }]
}

/// A ring like Tailwind `ring-{width} ring-{color}`, drawn as a zero-blur spread shadow.
pub fn ring(width: f32, color: impl Into<Hsla>) -> BoxShadow {
    BoxShadow { color: color.into(), offset: point(px(0.), px(0.)), blur_radius: px(0.), spread_radius: px(width) }
}

/// The tinted glass Electron shows for panels over moving content
/// (`--loom-panel` with `--loom-panel-border`). See UI_PLAYBOOK.md section 4.
pub fn glass(el: Div) -> Div {
    el.bg(theme::panel()).border_1().border_color(theme::panel_border())
}

/// Bottom-to-top scrim, like `bg-gradient-to-t from-black/{alpha} to-transparent`.
pub fn scrim_up(alpha: f32) -> gpui::Background {
    linear_gradient(0., linear_color_stop(black(alpha), 0.), linear_color_stop(black(0.), 1.))
}

/// Left-to-right scrim, like `bg-gradient-to-r from-black/{alpha} to-transparent`.
pub fn scrim_right(alpha: f32) -> gpui::Background {
    linear_gradient(90., linear_color_stop(black(alpha), 0.), linear_color_stop(black(0.), 1.))
}

/// Emulates `transition-transform duration-{ms} hover:scale-{scale}`.
///
/// GPUI has no element transforms, so the slot keeps the unscaled footprint for
/// layout and the content grows around its center by animating a negative inset.
/// Pass the owner's current hover state; changing it restarts the animation from
/// where it visually starts for that direction.
pub fn scale_slot(
    id: impl Into<ElementId>,
    hovered: bool,
    base: Size<Pixels>,
    scale: f32,
    duration_ms: u64,
    child: impl IntoElement,
) -> AnyElement {
    let id: ElementId = id.into();
    let grow_x = base.width * ((scale - 1.) / 2.);
    let grow_y = base.height * ((scale - 1.) / 2.);
    let inner = div().absolute().top_0().left_0().w(base.width).h(base.height).child(child);
    div()
        .relative()
        .w(base.width)
        .h(base.height)
        .flex_shrink_0()
        .child(inner.with_animation(
            ElementId::NamedInteger(format!("{id}-scale").into(), hovered as u64),
            Animation::new(Duration::from_millis(duration_ms)).with_easing(ease_in_out),
            move |el, t| {
                let k = if hovered { t } else { 1. - t };
                el.top(-grow_y * k).left(-grow_x * k).w(base.width + grow_x * 2. * k).h(base.height + grow_y * 2. * k)
            },
        ))
        .into_any_element()
}

/// Fades content in once, like Electron's `SafeArtwork` image reveal.
pub fn fade_in(id: impl Into<ElementId>, duration_ms: u64, child: impl IntoElement) -> AnyElement {
    div()
        .size_full()
        .child(child)
        .with_animation(
            id,
            Animation::new(Duration::from_millis(duration_ms)).with_easing(ease_in_out),
            |el, t| el.opacity(t),
        )
        .into_any_element()
}

/// Smoothly scrolls a rail or list, like `element.scrollBy({ behavior: 'smooth' })`.
/// `owner` is notified each frame so only that view repaints.
pub fn smooth_scroll<T: 'static>(
    handle: ScrollHandle,
    target: Point<Pixels>,
    duration: Duration,
    owner: WeakEntity<T>,
    cx: &mut App,
) {
    let start = handle.offset();
    let begun = Instant::now();
    cx.spawn(async move |cx| {
        loop {
            let t = (begun.elapsed().as_secs_f32() / duration.as_secs_f32()).min(1.);
            // easeOutCubic, close to the browser's smooth scroll curve.
            let eased = 1. - (1. - t).powi(3);
            handle.set_offset(point(
                start.x + (target.x - start.x) * eased,
                start.y + (target.y - start.y) * eased,
            ));
            if owner.update(cx, |_, cx| cx.notify()).is_err() || t >= 1. {
                break;
            }
            cx.background_executor().timer(Duration::from_millis(8)).await;
        }
    })
    .detach();
}

/// Scroll a rail by one visible page (Electron's rail arrows).
pub fn page_target(handle: &ScrollHandle, viewport: Pixels, forward: bool) -> Point<Pixels> {
    let offset = handle.offset();
    let max = handle.max_offset();
    // Offsets are negative in GPUI's scroll space.
    let step = viewport * 0.9;
    let x = if forward { offset.x - step } else { offset.x + step };
    point(x.clamp(-max.width, px(0.)), offset.y)
}

fn blur_cache() -> &'static Mutex<HashMap<String, Arc<RenderImage>>> {
    static CACHE: OnceLock<Mutex<HashMap<String, Arc<RenderImage>>>> = OnceLock::new();
    CACHE.get_or_init(|| Mutex::new(HashMap::new()))
}

/// A blurred copy of encoded image bytes for glass over known artwork
/// (CSS `backdrop-filter: blur(sigma)`). Call on the background executor; the
/// result is cached by `key`. Returns BGRA as GPUI's renderer expects.
pub fn blurred_backdrop(key: &str, bytes: &[u8], sigma: f32) -> Option<Arc<RenderImage>> {
    if let Some(hit) = blur_cache().lock().ok()?.get(key).cloned() {
        return Some(hit);
    }
    let source = image::load_from_memory(bytes).ok()?;
    // Blur a quarter-size copy: same look, a fraction of the work and memory.
    let small = source.thumbnail((source.width() / 4).max(1), (source.height() / 4).max(1));
    let mut blurred = image::imageops::fast_blur(&small.to_rgba8(), (sigma / 4.).max(0.5));
    for pixel in blurred.chunks_exact_mut(4) {
        pixel.swap(0, 2);
    }
    let rendered = Arc::new(RenderImage::new(SmallVec::<[Frame; 1]>::from_elem(Frame::new(
        RgbaImage::from_raw(blurred.width(), blurred.height(), blurred.into_raw())?,
    ), 1)));
    let mut cache = blur_cache().lock().ok()?;
    if cache.len() >= 16 {
        cache.clear();
    }
    cache.insert(key.to_owned(), rendered.clone());
    Some(rendered)
}

/// CSS `cubic-bezier(x1, y1, x2, y2)` timing, for `gpui-animation` transitions.
/// `TAILWIND_EASE` is Tailwind's default `transition` curve.
#[derive(Clone, Copy)]
pub struct CubicBezier(pub f32, pub f32, pub f32, pub f32);

pub const TAILWIND_EASE: CubicBezier = CubicBezier(0.4, 0.0, 0.2, 1.0);
pub const EASE_OUT: CubicBezier = CubicBezier(0.0, 0.0, 0.2, 1.0);
pub const EASE_IN_OUT: CubicBezier = CubicBezier(0.4, 0.0, 0.2, 1.0);

impl CubicBezier {
    fn sample(a: f32, b: f32, t: f32) -> f32 {
        // Bezier with endpoints 0 and 1 and control points a, b.
        let u = 1. - t;
        3. * u * u * t * a + 3. * u * t * t * b + t * t * t
    }
}

impl gpui_animation::transition::Transition for CubicBezier {
    fn calculate(&self, progress: f32) -> f32 {
        let x = progress.clamp(0., 1.);
        // Solve x(t) = progress by bisection; 20 steps is far below a pixel.
        let (mut lo, mut hi) = (0f32, 1f32);
        for _ in 0..20 {
            let mid = (lo + hi) / 2.;
            if Self::sample(self.0, self.2, mid) < x { lo = mid } else { hi = mid }
        }
        Self::sample(self.1, self.3, (lo + hi) / 2.)
    }
}

/// `transition-transform duration-{ms} hover:scale-{scale}` on hover of this element.
///
/// The returned slot keeps the unscaled footprint so surrounding layout never
/// moves; `content` grows around its center. Use [`grow_when`] when a parent
/// (for example a whole card) owns the hover state.
pub fn hover_grow(
    id: impl Into<ElementId>,
    base: Size<Pixels>,
    scale: f32,
    duration_ms: u64,
    content: Div,
) -> Div {
    use gpui_animation::animation::TransitionExt as _;
    let id: ElementId = id.into();
    let (gx, gy) = (base.width * ((scale - 1.) / 2.), base.height * ((scale - 1.) / 2.));
    let inner = content
        .id(id.clone())
        .absolute()
        .top_0()
        .left_0()
        .w(base.width)
        .h(base.height)
        .with_transition(id)
        .transition_on_hover(Duration::from_millis(duration_ms), TAILWIND_EASE, move |hovered, style| {
            if *hovered {
                style.w(base.width + gx * 2.).h(base.height + gy * 2.).mt(-gy).ml(-gx)
            } else {
                style.w(base.width).h(base.height).mt(px(0.)).ml(px(0.))
            }
        });
    div().relative().w(base.width).h(base.height).flex_shrink_0().child(inner)
}

/// Like [`hover_grow`], driven by state the caller owns (`group-hover:scale-*`).
/// The caller must `cx.notify()` when `active` changes.
pub fn grow_when(
    id: impl Into<ElementId>,
    active: bool,
    base: Size<Pixels>,
    scale: f32,
    duration_ms: u64,
    content: Div,
) -> Div {
    use gpui_animation::animation::TransitionExt as _;
    let id: ElementId = id.into();
    let (gx, gy) = (base.width * ((scale - 1.) / 2.), base.height * ((scale - 1.) / 2.));
    let inner = content
        .id(id.clone())
        .absolute()
        .top_0()
        .left_0()
        .w(base.width)
        .h(base.height)
        .with_transition(id)
        .transition_when_else(
            active,
            Duration::from_millis(duration_ms),
            TAILWIND_EASE,
            move |style| style.w(base.width + gx * 2.).h(base.height + gy * 2.).mt(-gy).ml(-gx),
            move |style| style.w(base.width).h(base.height).mt(px(0.)).ml(px(0.)),
        );
    div().relative().w(base.width).h(base.height).flex_shrink_0().child(inner)
}

thread_local! {
    /// The axis the current wheel/trackpad gesture is locked to, and when its last event arrived.
    static GESTURE: std::cell::Cell<Option<(Instant, bool)>> = const { std::cell::Cell::new(None) };
}

/// Events closer together than this belong to one trackpad gesture (including momentum).
const GESTURE_GAP: Duration = Duration::from_millis(160);

/// Decides once per gesture whether it is horizontal, like a browser's scroll latching.
/// A gesture is horizontal only when it starts mostly sideways, or Shift turns a
/// mouse wheel sideways.
fn gesture_is_horizontal(delta: Point<Pixels>, shift: bool) -> bool {
    let now = Instant::now();
    if let Some((last, horizontal)) = GESTURE.get()
        && now.duration_since(last) < GESTURE_GAP
    {
        GESTURE.set(Some((now, horizontal)));
        return horizontal;
    }
    let horizontal = (shift && delta.x.is_zero() && !delta.y.is_zero())
        || delta.x.abs() > delta.y.abs() * 1.2;
    GESTURE.set(Some((now, horizontal)));
    horizontal
}

/// A horizontal rail (Electron's `overflow-x-auto` media rails) that never steals
/// vertical scrolling.
///
/// GPUI's own horizontal scroll turns plain vertical wheel movement into sideways
/// movement, and lets a rail and its page both move during one gesture. This keeps
/// the offset on `handle` but moves it only for gestures that are horizontal, and
/// then stops the event so the page underneath stays still.
pub fn horizontal_rail(el: gpui::Stateful<Div>, handle: &ScrollHandle) -> gpui::Stateful<Div> {
    let rail = handle.clone();
    el.track_scroll(handle)
        .overflow_x_hidden()
        .on_scroll_wheel(move |event, window, cx| {
            let delta = event.delta.pixel_delta(window.line_height());
            if !gesture_is_horizontal(delta, event.modifiers.shift) {
                return;
            }
            let dx = if delta.x.is_zero() { delta.y } else { delta.x };
            let offset = rail.offset();
            let max = rail.max_offset();
            let x = (offset.x + dx).clamp(-max.width, px(0.));
            if x != offset.x {
                rail.set_offset(point(x, offset.y));
                window.refresh();
            }
            cx.stop_propagation();
        })
}

/// Restrict a scroll container to its own axis, so a sideways gesture never
/// scrolls a vertical page (GPUI otherwise converts it).
pub trait ScrollAxisExt: Styled + Sized {
    fn restrict_scroll_axis(mut self) -> Self {
        self.style().restrict_scroll_to_axis = Some(true);
        self
    }
}
impl<T: Styled> ScrollAxisExt for T {}

/// Electron's default toast (`ToastProvider.tsx`): top-right, 360px, surface/95,
/// panel border, shadow-2xl, info or alert icon, sliding in over 220ms.
/// Owners clear the message after `TOAST_DURATION` (see `ToastProvider` 5000ms).
pub const TOAST_DURATION: Duration = Duration::from_millis(5000);

pub fn toast(id: impl Into<ElementId>, message: gpui::SharedString, error: bool) -> AnyElement {
    let mut surface = theme::surface();
    surface.a = 0.95;
    let icon_color = if error { gpui::rgb(0xfca5a5) } else { theme::accent() };
    div()
        .absolute()
        .top(px(20.))
        .right(px(20.))
        .w(px(360.))
        .child(
            div()
                .relative()
                .flex()
                .gap_3()
                .p_3()
                .rounded_lg()
                .border_1()
                .border_color(theme::panel_border())
                .child(backdrop_blur(12., px(8.)))
                .bg(surface)
                .shadow(shadow_2xl())
                .text_color(theme::text())
                .child(
                    gpui::svg()
                        .path(if error { "alert-circle" } else { "info-circle" })
                        .size(px(20.))
                        .mt(px(2.))
                        .flex_shrink_0()
                        .text_color(icon_color),
                )
                .child(div().min_w_0().flex_1().text_sm().font_weight(gpui::FontWeight::SEMIBOLD).line_height(px(20.)).child(message)),
        )
        .with_animation(
            id,
            Animation::new(TOAST_DURATION),
            |el, t| {
                // loom-toast-lifecycle: ease in over the first ~220ms, hold, fade out at the end.
                let total = TOAST_DURATION.as_secs_f32();
                let elapsed = t * total;
                let enter = (elapsed / 0.22).min(1.);
                let enter = 1. - (1. - enter).powi(5);
                let exit = ((total - elapsed) / 0.3).clamp(0., 1.);
                el.opacity(enter * exit).top(px(20. - 8. * (1. - enter)))
            },
        )
        .into_any_element()
}


/// CSS `backdrop-filter: blur(radius) saturate(130%)` behind a glass surface.
///
/// Put it first inside the surface (`.relative()` with no background of its
/// own), then a tint layer, then content. Uses the Loom GPUI patch
/// (`vendor/gpui`, `Window::paint_backdrop_blur`); renderers without it draw
/// nothing, so the tint still shows.
pub fn backdrop_blur(radius: f32, corner_radius: Pixels) -> impl IntoElement {
    gpui::canvas(
        |_, _, _| {},
        move |bounds, _, window, _| {
            // `rounded_full` surfaces pass a huge radius; clamp it to a pill.
            let corner = corner_radius.min(bounds.size.width.min(bounds.size.height) / 2.);
            window.paint_backdrop_blur(bounds, gpui::Corners::all(corner), px(radius));
        },
    )
    .absolute()
    .top_0()
    .left_0()
    .size_full()
}

/// A frosted surface: blurred backdrop, then `tint` and an optional border,
/// matching Electron's glass classes. `corner_radius` must match the surface.
pub fn frosted(el: Div, radius: f32, corner_radius: Pixels, tint: impl Into<Hsla>, border: Option<Hsla>) -> Div {
    let tint: Hsla = tint.into();
    el.relative()
        .when(corner_radius >= FULL_ROUND, |d| d.rounded_full())
        .when(corner_radius < FULL_ROUND, |d| d.rounded(corner_radius))
        .child(backdrop_blur(radius, corner_radius))
        .child(
            div()
                .absolute()
                .top_0()
                .left_0()
                .size_full()
                .when(corner_radius >= FULL_ROUND, |d| d.rounded_full())
                .when(corner_radius < FULL_ROUND, |d| d.rounded(corner_radius))
                .bg(tint)
                .when_some(border, |d, color| d.border_1().border_color(color)),
        )
}

/// Pass as `corner_radius` for `rounded-full` surfaces.
pub const FULL_ROUND: Pixels = px(9999.);
