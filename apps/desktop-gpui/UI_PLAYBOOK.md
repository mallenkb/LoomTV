# GPUI UI playbook for Electron parity

How to reproduce the Electron renderer's look and feel in this GPUI client (gpui 0.2.2). The Electron renderer in `apps/desktop/src` is the source of truth. Read its React and Tailwind code for exact values instead of eyeballing screenshots.

## 1. Tokens

Use `src/theme.rs`, never raw hex. It mirrors `:root[data-theme="dark"][data-home-style="modern"]` in `apps/desktop/src/index.css`. The accent follows the profile setting through `theme::accent()`.

## 2. Tailwind to GPUI

| Tailwind | GPUI |
| --- | --- |
| `p-4`, `gap-3`, `w-12` | `p_4()`, `gap_3()`, `w_12()` (same 4px scale), or `theme::tw(n)` |
| `w-[clamp(112px,12vw,200px)]` | `theme::clamp(112., window.viewport_size().width * 0.12, 200.)` |
| `rounded-full` on an image | `.rounded_full()` on the `img()` itself. `overflow_hidden()` clips to a rectangle only. |
| `object-cover` | `img(..).object_fit(ObjectFit::Cover)` |
| `truncate`, `line-clamp-2` | `.truncate()`, `.line_clamp(2)` |
| `bg-gradient-to-t from-black/80` | `.bg(linear_gradient(0., linear_color_stop(black_a80, 0.), linear_color_stop(transparent, 1.)))` |
| `shadow-lg` | `BoxShadow { offset: (0,10), blur: 15, spread: -3, color: black/10 }` plus `(0,4), 6, -4` (Tailwind uses two layers) |
| `opacity-60` | `.opacity(0.6)` |
| `tracking-widest` | Not supported. Keep the font size and weight; accept the difference or draw the badge text with wider glyph spacing by hand only where it matters visually. |
| `text-[clamp(26px,3.2vw,40px)]` | `.text_size(theme::clamp(26., vw * 0.032, 40.))` |

## 3. Hover, focus and pressed states

- Colors, borders and backgrounds: `.hover(|s| ..)`, `.focus(|s| ..)`, `.active(|s| ..)`. For a child that reacts to its card being hovered, put `.group("card")` on the card and `.group_hover("card", |s| ..)` on the child.
- Transitions (Electron uses `transition-* duration-150/200/300`): use `gpui-animation` 0.2.x (`.with_transition(id).transition_on_hover(Duration::from_millis(150), EaseInOutQuad, |hovered, style| ..)`). It works with gpui 0.2.2 and animates size, padding, margin, opacity, colors, radii and shadows. Without it, use `with_animation` keyed on the state so a state change restarts the animation.
- `group-hover:scale-105`: GPUI has no element transforms. Reserve the scaled footprint so layout doesn't move, then animate the inner element's size and negative margin, or its absolute inset, from 0 to -2.5% of the size. Keep the visual center fixed.

## 4. Glass and blur

Stock GPUI has no per-element backdrop blur. It only offers window-level blur.

- Glass over a known image (hero chips, the Continue Watching bar over its own thumbnail): blur that image once off the main thread (`image::imageops::fast_blur` at about 1/4 scale, then upscale), cache it, and draw the cropped region under a translucent tint. This looks the same as CSS `backdrop-filter: blur()`.
- Glass over scrolling content (the top category pill bar, search frame): use Electron's tint values (`theme::panel()` and `theme::panel_border()`) plus its border and shadow. This is the fallback Electron itself shows when blur is unavailable.
- A true backdrop blur needs a renderer patch (Metal: copy the region, two separable Gaussian passes). Cap ships one for Zed's GPUI. Treat it as a later step, not a blocker.

## 5. Images

- SVG drawn as an image: gpui 0.2.2 rasterizes it at 1x and leaves red and blue swapped. Use the approach in `src/profile_avatar.rs`: resvg at the needed device-pixel size, swap to BGRA, cache.
- Posters and backdrops: decode on the background executor at the display size times the scale factor, cache with an LRU limit (see gpui's `examples/image_gallery.rs`), and never decode in `render`.
- Loading: show `ContentShimmer`-style skeletons, then fade the image in over about 200ms with an opacity animation, like Electron's `SafeArtwork`.

## 6. Scrolling and lists

- Grids with many items: `uniform_list` over rows of cards so only visible rows render.
- Horizontal rails with arrow buttons: `overflow_x_scroll()` with a `ScrollHandle`. The arrows animate `set_offset` over about 300ms with ease-out, one page at a time, like Electron's `scrollBy({ behavior: 'smooth' })`.
- Trackpad scrolling is native and smooth. Don't intercept it.

## 7. Popovers, menus and tooltips

`anchored()` + `deferred()` for menus and popovers, positioned against the trigger's bounds. Tooltips (`DelayedIconTooltip`) appear after Electron's delay. Use a timer and `.tooltip()`.

## 8. Icons

Electron uses lucide-react. Copy the exact Lucide SVG (24x24 viewBox, stroke 2 unless the component passes `strokeWidth`) into `assets/` and draw it with `svg().path(..)` at the Tailwind size (`h-4 w-4` is 16px). Icon elements render crisply and take `text_color`.

## 9. Performance rules

- `render` must be cheap: no decoding, no sorting large lists, no string formatting of whole catalogs. Precompute in the model when data arrives.
- Keep entity state small, notify only the entity that changed, and avoid `cx.refresh_windows()` except for theme changes.
- Measure idle and scrolling memory against Electron (see the measurement script in the session notes) before and after each screen.

## References

- gpui 0.2.2 examples: `animation.rs`, `gradient.rs`, `opacity.rs`, `shadow.rs`, `image_gallery.rs`, `image_loading.rs`, `uniform_list.rs`, `scrollable.rs` in `~/.cargo/registry/src/*/gpui-0.2.2/examples`.
- gpui-component 0.5.1 (last release on gpui 0.2.2): patterns for virtual lists, skeletons, scrollbars, popovers and theming. https://github.com/longbridge/gpui-component
- gpui-animation (works with gpui 0.2.2): hover and state transitions. https://docs.rs/crate/gpui-animation/latest
- Backdrop blur status: https://github.com/longbridge/gpui-kit/issues/3598 and Cap's Metal implementation https://github.com/CapSoftware/Cap/pull/3512
