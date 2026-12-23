//! Design tokens copied from the Electron renderer (`apps/desktop/src/index.css`),
//! dark theme with the modern home style. Use these names instead of raw hex
//! values so every GPUI screen matches the Electron app.
//!
//! Electron reference:
//! - `:root[data-theme="dark"][data-home-style="modern"]` for surfaces and text
//! - `--loom-accent` comes from the profile accent (Settings > Appearance)
#![allow(dead_code)]

use gpui::{Hsla, Rgba, px, Pixels};

fn hex(value: u32) -> Rgba {
    gpui::rgb(value)
}

fn hexa(value: u32, alpha: f32) -> Rgba {
    let mut color = gpui::rgb(value);
    color.a = alpha;
    color
}

/// `--loom-bg`
pub fn bg() -> Rgba { hex(0x050608) }
/// `--loom-sidebar`
pub fn sidebar() -> Rgba { hex(0x050608) }
/// `--loom-surface`
pub fn surface() -> Rgba { hex(0x111111) }
/// `--loom-surface-2`
pub fn surface_2() -> Rgba { hex(0x0b0b0c) }
/// `--loom-surface-3`
pub fn surface_3() -> Rgba { hex(0x202022) }
/// `--loom-panel`
pub fn panel() -> Rgba { hexa(0x0c0c0e, 0.72) }
/// `--loom-panel-border`
pub fn panel_border() -> Rgba { hexa(0xffffff, 0.10) }
/// `--loom-text`
pub fn text() -> Rgba { hex(0xffffff) }
/// `--loom-muted`
pub fn muted() -> Rgba { hexa(0xffffff, 0.62) }
/// `--loom-faint`
pub fn faint() -> Rgba { hexa(0xffffff, 0.38) }
/// `--loom-border`
pub fn border() -> Rgba { hexa(0xffffff, 0.08) }
/// `--loom-control-veil`
pub fn control_veil() -> Rgba { hexa(0xffffff, 0.10) }
/// `--loom-sidebar-active-bg`
pub fn sidebar_active_bg() -> Rgba { hexa(0xfafaf9, 0.10) }
/// `--loom-active-bg`
pub fn active_bg() -> Rgba { hexa(0x44403c, 0.40) }
/// `--loom-accent-foreground`
pub fn accent_foreground() -> Rgba { hex(0x0a0a0a) }
/// Tailwind `red-400`, used for inline errors.
pub fn error() -> Rgba { hex(0xf87171) }

/// `--loom-accent`, following the active profile's accent setting.
pub fn accent() -> Rgba {
    crate::appearance::rgb(0xffac38)
}

/// `--loom-accent` at an alpha, for rings and glows.
pub fn accent_alpha(alpha: f32) -> Rgba {
    let mut color = accent();
    color.a = alpha;
    color
}

pub fn hsla(color: Rgba) -> Hsla {
    color.into()
}

/// Tailwind spacing and radius scale (1 unit = 4px), for porting class names.
pub fn tw(units: f32) -> Pixels {
    px(units * 4.0)
}

/// `--radius` (0.5rem) and its Tailwind aliases.
pub mod radius {
    use gpui::{Pixels, px};
    pub fn sm() -> Pixels { px(4.) }
    pub fn md() -> Pixels { px(6.) }
    pub fn lg() -> Pixels { px(8.) }
    pub fn xl() -> Pixels { px(12.) }
    pub fn xxl() -> Pixels { px(16.) }
}

/// CSS `clamp(min, preferred, max)` for viewport-relative sizes.
pub fn clamp(min: f32, preferred: Pixels, max: f32) -> Pixels {
    preferred.clamp(px(min), px(max))
}
