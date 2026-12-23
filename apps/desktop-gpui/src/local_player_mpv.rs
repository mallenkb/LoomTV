use super::{
    history::Captions,
    server,
    surface::Surface,
    vlc::{Control, Decoder, Phase, Source, State},
};
use anyhow::{Result, anyhow, bail, ensure};
use serde_json::{Value, json};
use std::{
    ffi::{CStr, CString, c_char, c_int, c_void},
    path::{Path, PathBuf},
};

type Handle = *mut c_void;
#[repr(C)]
struct ByteStream {
    input: Handle,
    open: unsafe extern "C" fn(Handle, *mut Handle, *mut u64) -> c_int,
    read: unsafe extern "C" fn(Handle, *mut u8, usize) -> isize,
    seek: unsafe extern "C" fn(Handle, u64) -> c_int,
    close: unsafe extern "C" fn(Handle),
}

unsafe extern "C" {
    fn loom_mpv_bridge_version() -> u32;
    fn loom_mpv_create(library: *const c_char, error: *mut c_char, capacity: usize) -> Handle;
    fn loom_mpv_attach(
        engine: Handle,
        parent: Handle,
        error: *mut c_char,
        capacity: usize,
    ) -> c_int;
    fn loom_mpv_command(
        engine: Handle,
        request: u64,
        json: *const c_char,
        error: *mut c_char,
        capacity: usize,
    ) -> c_int;
    fn loom_mpv_poll(engine: Handle) -> *mut c_char;
    fn loom_mpv_free(allocation: Handle);
    fn loom_mpv_destroy(engine: Handle) -> c_int;
    fn loom_gpui_mpv_stream(engine: Handle, stream: *mut ByteStream) -> c_int;
    fn loom_gpui_mpv_observe_chapters(engine: Handle);
    fn loom_gpui_macos_at_least(major: c_int, minor: c_int, patch: c_int) -> bool;
}

fn compatible_library(path: &Path) -> bool {
    if !path.is_file() {
        return false;
    }
    let Some(parent) = path.parent() else {
        return false;
    };
    let inventory = parent.join("libmpv-inventory.json");
    if !inventory.exists() {
        return true;
    } // A system package is built for that host.
    let Ok(inventory) = std::fs::File::open(inventory) else {
        return false;
    };
    let Ok(data) = serde_json::from_reader::<_, Value>(inventory) else {
        return false;
    };
    let Some(minimum) = data["minimumMacOS"].as_str() else {
        return false;
    };
    let Some(parts) = minimum
        .split('.')
        .map(|v| v.parse::<i32>().ok())
        .collect::<Option<Vec<_>>>()
    else {
        return false;
    };
    !parts.is_empty()
        && parts.len() <= 3
        && unsafe {
            loom_gpui_macos_at_least(
                parts[0],
                *parts.get(1).unwrap_or(&0),
                *parts.get(2).unwrap_or(&0),
            )
        }
}

fn create() -> Result<Handle> {
    ensure!(
        unsafe { loom_mpv_bridge_version() } == 2,
        "Incompatible mpv render bridge."
    );
    let mut paths = Vec::new();
    if let Some(path) = std::env::var_os("LOOMTV_LIBMPV_PATH")
        .map(PathBuf::from)
        .filter(|p| p.is_absolute())
    {
        paths.push(path);
    }
    if let Ok(exe) = std::env::current_exe()
        && let Some(parent) = exe.parent()
    {
        paths.push(parent.join("../Resources/mpv/lib/libmpv.dylib"));
    }
    if cfg!(debug_assertions) {
        paths.push(
            Path::new(env!("CARGO_MANIFEST_DIR")).join("../desktop/resources/mpv/lib/libmpv.dylib"),
        );
    }
    paths.extend([
        "/opt/homebrew/lib/libmpv.dylib".into(),
        "/usr/local/lib/libmpv.dylib".into(),
    ]);
    for path in paths.into_iter().filter(|p| compatible_library(p)) {
        let path = CString::new(path.as_os_str().as_encoded_bytes())?;
        let mut error = [0; 512];
        let handle = unsafe { loom_mpv_create(path.as_ptr(), error.as_mut_ptr(), error.len()) };
        if !handle.is_null() {
            return Ok(handle);
        }
    }
    bail!("No compatible libmpv runtime is available.")
}

pub(super) struct Player {
    engine: Handle,
    state: State,
    loaded: bool,
    paused: bool,
    buffering: bool,
    ended: bool,
    // Both allocations stay at stable addresses until native destroy returns.
    input: Option<Box<server::Input>>,
    callbacks: Option<Box<ByteStream>>,
}

impl Player {
    pub fn open(source: &Source, surface: &Surface, style: Captions) -> Result<Self> {
        let mut player = Self {
            engine: create()?,
            loaded: false,
            paused: false,
            buffering: false,
            ended: false,
            state: State {
                speed: 1.,
                volume: 100,
                audio_id: -1,
                subtitle_id: -1,
                ..Default::default()
            },
            callbacks: None,
            input: None,
        };
        let mut error = [0; 512];
        ensure!(
            unsafe {
                loom_mpv_attach(
                    player.engine,
                    surface.address as Handle,
                    error.as_mut_ptr(),
                    error.len(),
                )
            } >= 0,
            "Could not attach the mpv video renderer."
        );
        unsafe {
            loom_gpui_mpv_observe_chapters(player.engine);
        }
        let address = match source {
            Source::File(path) => {
                ensure!(path.is_file(), "This file is unavailable.");
                // The command bridge accepts UTF-8. File URLs retain exact Unix bytes.
                url::Url::from_file_path(path)
                    .map_err(|_| anyhow!("Invalid media path."))?
                    .to_string()
            }
            Source::Relay(url) | Source::Hls(url, ..) => url.to_string(),
            Source::Stream(stream) => {
                let mut input = server::Input::new(stream.clone())?;
                let mut callbacks = Box::new(ByteStream {
                    input: (&mut *input as *mut server::Input).cast(),
                    open: server::open,
                    read: server::read,
                    seek: server::seek,
                    close: server::close,
                });
                ensure!(
                    unsafe { loom_gpui_mpv_stream(player.engine, &mut *callbacks) } >= 0,
                    "Could not register the server media stream."
                );
                player.input = Some(input);
                player.callbacks = Some(callbacks);
                "loom-media://current".into()
            }
        };
        match style {
            Captions::Large => player.set("sub-scale", json!(1.45))?,
            Captions::HighContrast => {
                player.set("sub-scale", json!(1.25))?;
                player.set("sub-back-color", json!("#000000"))?;
                player.set("sub-border-style", json!("background-box"))?;
            }
            Captions::Standard => {}
        }
        player.command(json!(["loadfile", address, "replace"]))?;
        Ok(player)
    }

    fn command(&self, args: Value) -> Result<()> {
        let request = if args[0].as_str() == Some("loadfile") {
            2
        } else {
            1
        };
        let data = CString::new(serde_json::to_vec(&args)?)?;
        let mut error = [0; 512];
        ensure!(
            unsafe {
                loom_mpv_command(
                    self.engine,
                    request,
                    data.as_ptr(),
                    error.as_mut_ptr(),
                    error.len(),
                )
            } >= 0,
            "mpv could not apply the playback command."
        );
        Ok(())
    }
    fn set(&self, property: &str, value: Value) -> Result<()> {
        self.command(json!(["set_property", property, value]))
    }

    fn update(&mut self, event: &Value) -> Result<()> {
        let data = &event["data"];
        match event["event"].as_str() {
            Some("file-loaded") => self.loaded = true,
            Some("command-reply")
                if event["request_id"].as_u64() == Some(2)
                    && event["error"]
                        .as_str()
                        .is_some_and(|error| error != "success") =>
            {
                bail!("mpv could not open this stream.")
            }
            Some("bridge-error") => bail!("The mpv renderer stopped."),
            Some("end-file") => match event["reason"].as_str() {
                Some("eof") => self.ended = true,
                Some("stop" | "quit") => self.ended = true,
                _ => bail!("mpv could not decode this stream."),
            },
            Some("property-change") if !data.is_null() => match event["name"].as_str() {
                Some("time-pos") => self.state.time = (data.as_f64().unwrap_or(0.) * 1000.) as i64,
                Some("duration") => {
                    self.state.duration = (data.as_f64().unwrap_or(0.) * 1000.) as i64
                }
                Some("pause") => self.paused = data.as_bool() == Some(true),
                Some("eof-reached") if data.as_bool() == Some(true) => self.ended = true,
                Some("paused-for-cache") => self.buffering = data.as_bool() == Some(true),
                Some("volume") => self.state.volume = data.as_f64().unwrap_or(0.).round() as i32,
                Some("speed") => self.state.speed = data.as_f64().unwrap_or(1.) as f32,
                Some("mute") => self.state.muted = data.as_bool() == Some(true),
                Some("chapter-list") => {
                    let mut chapters: Vec<_> = data
                        .as_array()
                        .into_iter()
                        .flatten()
                        .take(10_000)
                        .filter_map(|chapter| {
                            let time = chapter["time"].as_f64()?;
                            if !time.is_finite() || time < 0. {
                                return None;
                            }
                            Some(super::vlc::Chapter {
                                manual: false,
                                start_ms: (time * 1000.).round() as i64,
                                title: chapter["title"].as_str().unwrap_or_default().to_owned(),
                                end_ms: None,
                            })
                        })
                        .collect();
                    chapters.sort_by_key(|c| c.start_ms);
                    self.state.chapters = chapters.into();
                }
                Some("track-list") => {
                    self.state.audio = vec![(-1, "Off".into())];
                    self.state.subtitles = vec![(-1, "Off".into())];
                    self.state.audio_id = -1;
                    self.state.subtitle_id = -1;
                    for track in data.as_array().into_iter().flatten() {
                        let Some(id) = track["id"].as_i64().and_then(|n| i32::try_from(n).ok())
                        else {
                            continue;
                        };
                        let (list, selected) = match track["type"].as_str() {
                            Some("audio") => (&mut self.state.audio, &mut self.state.audio_id),
                            Some("sub") => (&mut self.state.subtitles, &mut self.state.subtitle_id),
                            _ => continue,
                        };
                        if track["selected"].as_bool() == Some(true) {
                            *selected = id;
                        }
                        let label = track["title"]
                            .as_str()
                            .or(track["lang"].as_str())
                            .map(str::to_string)
                            .unwrap_or_else(|| format!("Track {id}"));
                        list.push((id, label));
                    }
                }
                _ => {}
            },
            _ => {}
        }
        Ok(())
    }
}

impl Decoder for Player {
    fn state(&mut self) -> Result<State> {
        let events = unsafe { loom_mpv_poll(self.engine) };
        if !events.is_null() {
            let result: serde_json::Result<Vec<Value>> =
                serde_json::from_slice(unsafe { CStr::from_ptr(events) }.to_bytes());
            unsafe {
                loom_mpv_free(events.cast());
            }
            for event in result? {
                self.update(&event)?;
            }
        }
        self.state.phase = if self.ended {
            Phase::Ended
        } else if !self.loaded {
            Phase::Opening
        } else if self.paused {
            Phase::Paused
        } else if self.buffering {
            Phase::Buffering
        } else {
            Phase::Playing
        };
        self.state.seekable = self.loaded && self.state.duration > 0;
        Ok(self.state.clone())
    }

    fn control(&mut self, cmd: Control) -> Result<()> {
        match cmd {
            Control::Episode(_) => Ok(()), // Routed by the playback worker.
            Control::Pause => self.set("pause", json!(!self.paused)),
            Control::SetPaused(paused) => self.set("pause", json!(paused)),
            Control::Seek(ms) => {
                self.command(json!(["seek", ms.max(0) as f64 / 1000., "absolute+exact"]))
            }
            Control::Skip(ms) => self.command(json!(["seek", ms as f64 / 1000., "relative+exact"])),
            Control::Mute => self.set("mute", json!(!self.state.muted)),
            Control::Volume(v) => self.set("volume", json!((self.state.volume + v).clamp(0, 100))),
            Control::Rate(v) => self.set("speed", json!(v)),
            Control::Audio(id) | Control::Subtitles(id) => self.set(
                if matches!(cmd, Control::Audio(_)) {
                    "aid"
                } else {
                    "sid"
                },
                if id == -1 { json!("no") } else { json!(id) },
            ),
            Control::AddSubtitles(path, _) => {
                ensure!(path.is_file(), "This subtitle file is unavailable.");
                let url = url::Url::from_file_path(path)
                    .map_err(|_| anyhow!("Invalid subtitle path."))?;
                self.command(json!(["sub-add", url.as_str(), "select"]))
            }
            Control::Delay { audio, offset } => {
                let current = if audio {
                    self.state.audio_delay
                } else {
                    self.state.subtitle_delay
                };
                let delay = (current + offset).clamp(-10_000, 10_000);
                self.set(
                    if audio { "audio-delay" } else { "sub-delay" },
                    json!(delay as f64 / 1000.),
                )?;
                if audio {
                    self.state.audio_delay = delay;
                } else {
                    self.state.subtitle_delay = delay;
                }
                Ok(())
            }
        }
    }
}

impl Drop for Player {
    fn drop(&mut self) {
        unsafe {
            loom_mpv_destroy(self.engine);
        }
    }
}
