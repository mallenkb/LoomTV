#[cfg(target_os = "macos")]
mod cocoa {
    use anyhow::{Result, anyhow};
    use dispatch2::MainThreadBound;
    use gpui::{Bounds, Pixels, Window};
    use objc2::{MainThreadMarker, MainThreadOnly, rc::Retained};
    use objc2_app_kit::NSView;
    use objc2_foundation::{NSPoint, NSRect, NSSize};
    use raw_window_handle::{HasWindowHandle, RawWindowHandle};
    use std::sync::Arc;

    #[derive(Clone)]
    pub struct Surface {
        view: Arc<MainThreadBound<Retained<NSView>>>,
        // The player worker passes this address directly to VLC. Only AppKit
        // and VLC message the view, and the worker holds its own strong lease.
        pub address: usize,
    }

    impl Surface {
        pub fn new(window: &Window) -> Result<Self> {
            let thread = MainThreadMarker::new()
                .ok_or_else(|| anyhow!("AppKit requires the main thread."))?;
            let RawWindowHandle::AppKit(handle) = HasWindowHandle::window_handle(window)?.as_raw()
            else {
                anyhow::bail!("This window has no AppKit video surface.");
            };
            // GPUI owns this NSView for the lifetime of the window handle.
            let parent = unsafe { handle.ns_view.cast::<NSView>().as_ref() };
            let view = NSView::initWithFrame(NSView::alloc(thread), NSRect::ZERO);
            parent.addSubview(&view);
            Ok(Self {
                address: Retained::as_ptr(&view) as usize,
                view: Arc::new(MainThreadBound::new(view, thread)),
            })
        }

        pub fn layout(&self, bounds: Bounds<Pixels>) {
            let Some(thread) = MainThreadMarker::new() else {
                return;
            };
            let view = self.view.get(thread);
            // The view is accessed on the AppKit main thread; GPUI owns its parent.
            let Some(parent) = (unsafe { view.superview() }) else {
                return;
            };
            let parent_bounds = parent.bounds();
            let height = f64::from(bounds.size.height).max(0.);
            let y = if parent.isFlipped() {
                f64::from(bounds.origin.y)
            } else {
                parent_bounds.size.height - f64::from(bounds.origin.y) - height
            };
            let frame = NSRect::new(
                NSPoint::new(
                    parent_bounds.origin.x + f64::from(bounds.origin.x),
                    parent_bounds.origin.y + y,
                ),
                NSSize::new(f64::from(bounds.size.width).max(0.), height),
            );
            if view.frame() != frame {
                view.setFrame(frame);
            }
        }

        pub fn detach(&self) {
            if let Some(thread) = MainThreadMarker::new() {
                self.view.get(thread).removeFromSuperview();
            }
        }
    }
}

#[cfg(target_os = "macos")]
pub use cocoa::Surface;

// LibVLC owns the video window on other platforms. Its transport and
// track controls still live in the GPUI window.
#[cfg(not(target_os = "macos"))]
#[derive(Clone)]
pub struct Surface;

#[cfg(not(target_os = "macos"))]
impl Surface {
    pub fn new(_: &gpui::Window) -> anyhow::Result<Self> {
        Ok(Self)
    }
    pub fn layout(&self, _: gpui::Bounds<gpui::Pixels>) {}
    pub fn detach(&self) {}
}
