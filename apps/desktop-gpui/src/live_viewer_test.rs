use super::*;
use std::time::{Duration, Instant};

#[link(name = "CoreGraphics", kind = "framework")]
unsafe extern "C" {
    fn CGDisplayIsBuiltin(display: u32) -> u32;
}

/// Exercise the real WebKit bridge without displaying a window or entering credentials.
pub(super) fn run() -> Result<()> {
    appearance::load();
    Application::headless().with_assets(shell::Icons).run(|cx| {
        let display = cx.displays().into_iter().find(|d| {
            // CoreGraphics takes a display ID and does not retain a pointer.
            unsafe { CGDisplayIsBuiltin(d.id().into()) != 0 }
        }).expect("the built-in display is required for the live viewer test");
        let options = WindowOptions {
            display_id: Some(display.id()),
            window_bounds: Some(WindowBounds::Windowed(Bounds::centered(
                Some(display.id()), size(px(1280.), px(800.)), cx,
            ))),
            show: false,
            focus: false,
            ..Default::default()
        };
        let window = cx.open_window(options, |window, cx| {
            cx.new(|cx| Desktop::new(Ok(None), window, cx))
        }).expect("create an offscreen GPUI window");
        cx.spawn(async move |cx| {
            let deadline = Instant::now() + Duration::from_secs(30);
            loop {
                let (ready, screen, notice) = window.update(cx, |view, _, _| {
                    (view.bridge_ready, view.screen, view.notice.clone())
                }).expect("read native GPUI state");
                if ready && matches!(screen, Screen::Account | Screen::Library) {
                    println!("GPUI reached its native {} screen through WebKit.",
                        if screen == Screen::Account { "account" } else { "library" });
                    std::process::exit(0);
                }
                if Instant::now() >= deadline {
                    eprintln!("The native account or library screen did not open. Bridge ready: {ready}. {notice}");
                    std::process::exit(1);
                }
                gpui::Timer::after(Duration::from_millis(100)).await;
            }
        }).detach();
    });
    Ok(())
}
