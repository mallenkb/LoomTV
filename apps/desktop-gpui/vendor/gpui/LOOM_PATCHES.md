# Loom patches to gpui 0.2.2

This is gpui 0.2.2 from crates.io with the changes below. `apps/desktop-gpui/Cargo.toml` routes every `gpui` dependency here through `[patch.crates-io]`, including the one inside `gpui-animation`.

## Backdrop blur

Stock gpui can only blur a whole window. Loom's Electron renderer uses CSS `backdrop-filter: blur() saturate(130%)` on its floating nav, search, Continue Watching bar, hero actions, rail arrows, toasts and detail buttons, so this patch adds a per-element backdrop blur.

- `src/scene.rs`: new `BackdropBlur` primitive and `PrimitiveBatch::BackdropBlurs`. It is ordered by `sample_bounds` (its bounds grown by three blur radii) so everything it reads is drawn first, and it sorts before other kinds at an equal draw order so it stays under its own tint.
- `src/window.rs`: `Window::paint_backdrop_blur(bounds, corner_radii, radius)`.
- `src/platform/mac/metal_renderer.rs`: the layer is no longer framebuffer-only. For each blur the renderer ends the current pass, copies the region from the frame at 1/4 size, runs a horizontal then a vertical Gaussian pass into two scratch textures that follow the window size, then draws the result back clipped to the element's rounded corners and content mask, and resumes the main pass.
- `src/platform/mac/shaders.metal`: `backdrop_pass_vertex`, `backdrop_downsample_fragment`, `backdrop_gaussian_fragment`, `backdrop_composite_vertex/fragment`. The composite applies CSS `saturate(130%)`.
- `build.rs`: exports `BackdropBlur` and `BlurInputIndex` to the generated shader header.
- `src/platform/blade/blade_renderer.rs` and `src/platform/windows/directx_renderer.rs`: the new batch is skipped, so Linux and Windows show the tint only.

Cost: four extra render passes per visible blur, at quarter resolution. Keep blur off small repeated chips (poster badges) and flat backgrounds where it cannot change the result.

Prior art: Cap's macOS glass patch for Zed's gpui (https://github.com/CapSoftware/Cap/pull/3512) and the backdrop-material proposal for gpui-kit (https://github.com/longbridge/gpui-kit/issues/3598).
