use super::vlc::{Control, Phase, State};
use std::{
    ffi::{CString, c_char, c_void},
    sync::mpsc::Sender,
    time::{Duration, Instant},
};

type Handle = *mut c_void;
unsafe extern "C" {
    fn loom_gpui_now_playing_create(
        name: *const c_char,
        sender: Handle,
        send: unsafe extern "C" fn(Handle, i32, i64),
        release: unsafe extern "C" fn(Handle),
    ) -> Handle;
    fn loom_gpui_now_playing_update(
        session: Handle,
        position: f64,
        duration: f64,
        speed: f64,
        paused: bool,
        seekable: bool,
        previous: bool,
        next: bool,
    );
    fn loom_gpui_now_playing_close(session: Handle);
}

unsafe extern "C" fn send(raw: Handle, action: i32, ms: i64) {
    let sender = unsafe { &*raw.cast::<Sender<Control>>() };
    let command = match action {
        0 => Control::Pause,
        1 => Control::SetPaused(false),
        2 => Control::SetPaused(true),
        3 => Control::Seek(ms),
        4 => Control::Skip(-ms.max(0)),
        5 => Control::Skip(ms.max(0)),
        6 => Control::Episode(false),
        7 => Control::Episode(true),
        _ => return,
    };
    let _ = sender.send(command);
}

unsafe extern "C" fn release(raw: Handle) {
    drop(unsafe { Box::from_raw(raw.cast::<Sender<Control>>()) });
}

pub(super) struct NowPlaying {
    handle: Handle,
    last: Option<(Instant, i64, i64, f32)>,
}

impl NowPlaying {
    pub fn new(title: &str, sender: Sender<Control>) -> Option<Self> {
        let title = CString::new(title).ok()?;
        let sender = Box::into_raw(Box::new(sender)).cast();
        let handle = unsafe { loom_gpui_now_playing_create(title.as_ptr(), sender, send, release) };
        (!handle.is_null()).then_some(Self { handle, last: None })
    }

    pub fn update(&mut self, state: &State, previous: bool, next: bool) {
        let paused = state.phase != Phase::Playing;
        let rate = if paused { 0. } else { state.speed };
        let now = Instant::now();
        if let Some((instant, position, duration, previous_rate)) = self.last {
            let elapsed = now.duration_since(instant);
            let estimate =
                position + (elapsed.as_secs_f64() * 1000. * f64::from(previous_rate)) as i64;
            if duration == state.duration
                && previous_rate == rate
                && elapsed < Duration::from_secs(5)
                && state.time.abs_diff(estimate) < 1500
            {
                return;
            }
        }
        unsafe {
            loom_gpui_now_playing_update(
                self.handle,
                state.time as f64 / 1000.,
                state.duration as f64 / 1000.,
                f64::from(state.speed),
                paused,
                state.seekable,
                previous,
                next,
            );
        }
        self.last = Some((now, state.time, state.duration, rate));
    }
}

impl Drop for NowPlaying {
    fn drop(&mut self) {
        unsafe {
            loom_gpui_now_playing_close(self.handle);
        }
    }
}
