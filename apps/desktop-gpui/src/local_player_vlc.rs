use super::{
    history::{Captions, Resume},
    server,
    surface::Surface,
};
use anyhow::{Context as _, Result, anyhow, bail, ensure};
use libloading::Library;
use std::sync::Arc;
use std::{
    ffi::{CStr, CString, c_char, c_int, c_void},
    path::{Path, PathBuf},
    sync::{Mutex, OnceLock, mpsc},
    time::{Duration, Instant},
};

type Handle = *mut c_void;

#[repr(C)]
struct TrackDescription {
    id: c_int,
    name: *const c_char,
    next: *mut TrackDescription,
}

// The types here are the public VLC 3 ABI in libvlc_media_player.h.
// The library outlives every function pointer, including during teardown.
macro_rules! vlc_api {
    ($( $(#[$attribute:meta])* $name:ident ($($arg:ty),*) $(-> $ret:ty)? ),* $(,)?) => {
        struct Api {
            _library: Library,
            _core: Option<Library>,
            $($(#[$attribute])* $name: unsafe extern "C" fn($($arg),*) $(-> $ret)?,)*
        }
        impl Api {
            unsafe fn bind(library: Library, core: Option<Library>) -> Result<Self> {
                unsafe {
                    let version = library.get::<unsafe extern "C" fn() -> *const c_char>(b"libvlc_get_version\0")?();
                    ensure!(!version.is_null() && CStr::from_ptr(version).to_bytes().starts_with(b"3."), "Loom requires VLC 3.");
                    Ok(Self {
                        $($(#[$attribute])* $name: *library.get(concat!("libvlc_", stringify!($name), "\0").as_bytes())?,)*
                        _library: library,
                        _core: core,
                    })
                }
            }
        }
    }
}
#[repr(C)]
struct ChapterDescription {
    start: i64,
    duration: i64,
    title: *const c_char,
}

vlc_api! {
    new(c_int, *const *const c_char) -> Handle,
    release(Handle),
    media_new_location(Handle, *const c_char) -> Handle,
    media_new_callbacks(Handle, unsafe extern "C" fn(Handle, *mut Handle, *mut u64) -> c_int,
        unsafe extern "C" fn(Handle, *mut u8, usize) -> isize, unsafe extern "C" fn(Handle, u64) -> c_int,
        unsafe extern "C" fn(Handle), Handle) -> Handle,
    media_release(Handle),
    media_player_new_from_media(Handle) -> Handle,
    media_player_release(Handle),
    #[cfg(target_os = "macos")] media_player_set_nsobject(Handle, Handle),
    media_player_play(Handle) -> c_int,
    media_player_stop(Handle),
    media_player_pause(Handle),
    media_player_set_pause(Handle, c_int),
    media_player_get_state(Handle) -> c_int,
    media_player_get_time(Handle) -> i64,
    media_player_get_title(Handle) -> c_int,
    media_player_has_vout(Handle) -> u32,
    video_get_track_count(Handle) -> c_int,
    video_get_track(Handle) -> c_int,
    media_player_get_chapter_count(Handle) -> c_int,
    media_player_get_full_chapter_descriptions(Handle, c_int, *mut *mut *mut ChapterDescription) -> c_int,
    chapter_descriptions_release(*mut *mut ChapterDescription, u32),
    media_player_get_length(Handle) -> i64,
    media_player_is_seekable(Handle) -> c_int,
    media_player_set_time(Handle, i64),
    media_player_get_rate(Handle) -> f32,
    media_player_set_rate(Handle, f32) -> c_int,
    audio_get_volume(Handle) -> c_int,
    audio_set_volume(Handle, c_int) -> c_int,
    audio_get_mute(Handle) -> c_int,
    audio_get_delay(Handle) -> i64,
    audio_set_delay(Handle, i64) -> c_int,
    video_get_spu_delay(Handle) -> i64,
    video_set_spu_delay(Handle, i64) -> c_int,
    audio_toggle_mute(Handle),
    audio_get_track(Handle) -> c_int,
    audio_set_track(Handle, c_int) -> c_int,
    audio_get_track_description(Handle) -> *mut TrackDescription,
    video_get_spu(Handle) -> c_int,
    video_set_spu(Handle, c_int) -> c_int,
    video_get_spu_description(Handle) -> *mut TrackDescription,
    track_description_list_release(*mut TrackDescription),
    media_player_add_slave(Handle, c_int, *const c_char, bool) -> c_int,
}

fn libraries() -> Vec<PathBuf> {
    let mut candidates = Vec::new();
    #[cfg(target_os = "macos")]
    let (platform, filename, layout) = ("darwin", "libvlc.dylib", "VLC.app/Contents/MacOS/lib");
    #[cfg(target_os = "windows")]
    let (platform, filename, layout) = ("win32", "libvlc.dll", "");
    #[cfg(not(any(target_os = "macos", target_os = "windows")))]
    let (platform, filename, layout) = ("linux", "libvlc.so.5", "lib");
    let arch = match std::env::consts::ARCH {
        "aarch64" => "arm64",
        "x86_64" => "x64",
        other => other,
    };
    if let Some(path) = std::env::var_os("LOOMTV_LIBVLC_PATH")
        .map(PathBuf::from)
        .filter(|p| p.is_absolute())
    {
        candidates.push(if path.is_dir() {
            path.join(filename)
        } else {
            path
        });
    }
    let mut roots = Vec::new();
    if let Ok(exe) = std::env::current_exe()
        && let Some(dir) = exe.parent()
    {
        roots.push(dir.join("../Resources/libvlc"));
        roots.push(dir.join("resources/libvlc"));
    }
    if cfg!(debug_assertions) {
        roots.push(PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../desktop/resources/libvlc"));
    }
    for root in roots {
        candidates.push(root.join("lib").join(filename));
        candidates.push(root.join(platform).join(arch).join(layout).join(filename));
        candidates.push(root.join(layout).join(filename));
    }
    #[cfg(target_os = "macos")]
    for library in [
        "/Applications/VLC.app/Contents/MacOS/lib/libvlc.dylib",
        "/Applications/VLC.app/Contents/Frameworks/libvlc.dylib",
        "/opt/homebrew/lib/libvlc.dylib",
        "/usr/local/lib/libvlc.dylib",
    ] {
        candidates.push(library.into());
    }
    #[cfg(target_os = "windows")]
    for dir in ["ProgramFiles", "ProgramFiles(x86)"]
        .into_iter()
        .filter_map(std::env::var_os)
    {
        candidates.push(PathBuf::from(dir).join("VideoLAN/VLC/libvlc.dll"));
    }
    #[cfg(target_os = "linux")]
    candidates.push(filename.into());
    candidates
}

#[cfg(target_os = "macos")]
pub fn prepare_runtime_environment() -> Result<()> {
    use std::os::unix::process::CommandExt as _;
    // VLC.app locates its plug-ins via its program name. The GPUI executable
    // needs the explicit directory before VLC opens its first instance.
    if std::env::var_os("VLC_PLUGIN_PATH").is_some() {
        return Ok(());
    }
    let plugins = std::env::var_os("LOOMTV_LIBVLC_PLUGIN_PATH")
        .map(PathBuf::from)
        .or_else(|| {
            let library = libraries().into_iter().find(|path| path.is_file())?;
            let dir = library.parent()?;
            [dir.join("../plugins"), dir.join("plugins")]
                .into_iter()
                .find(|p| p.is_dir())
        });
    if let Some(plugins) = plugins
        && plugins.is_absolute()
    {
        let mut launch = std::process::Command::new(std::env::current_exe()?);
        launch
            .args(std::env::args_os().skip(1))
            .env("VLC_PLUGIN_PATH", &plugins);
        if let Some(parent) = plugins.parent() {
            let share = parent.join("share");
            if share.is_dir() && std::env::var_os("VLC_DATA_PATH").is_none() {
                launch.env("VLC_DATA_PATH", share);
            }
        }
        return Err(launch.exec()).context("Could not start Loom with its VLC runtime");
    }
    Ok(())
}

#[cfg(target_os = "linux")]
pub fn prepare_runtime_environment() -> Result<()> {
    // VLC and GTK can both use Xlib. Initialize its thread support before
    // either opens the X11 display, as required by LibVLC's X11 backend.
    static X11: OnceLock<Library> = OnceLock::new();
    let x11 = unsafe { Library::new("libX11.so.6") }?;
    unsafe {
        ensure!(
            x11.get::<unsafe extern "C" fn() -> c_int>(b"XInitThreads\0")?() != 0,
            "Could not initialize X11 thread support."
        );
    }
    let _ = X11.set(x11);
    Ok(())
}

#[cfg(not(any(target_os = "macos", target_os = "linux")))]
pub fn prepare_runtime_environment() -> Result<()> {
    Ok(())
}

fn load() -> Result<&'static Api> {
    static API: OnceLock<Api> = OnceLock::new();
    if let Some(api) = API.get() {
        return Ok(api);
    }
    let mut failure = None;
    for path in libraries() {
        if path.is_absolute() && !path.is_file() {
            continue;
        }
        // The macOS runtime uses @rpath/libvlccore.dylib without its own
        // search path. Preload its sibling by absolute path as VLC.app does.
        #[cfg(target_os = "macos")]
        let core = path
            .parent()
            .map(|dir| dir.join("libvlccore.dylib"))
            .filter(|p| p.is_file())
            .and_then(|p| unsafe { Library::new(p).ok() });
        #[cfg(not(target_os = "macos"))]
        let core = None;
        // Load from our packaged locations or a system installation. On
        // Windows, resolve VLC's dependent DLLs next to the chosen library.
        #[cfg(target_os = "windows")]
        let library: Result<Library, _> = unsafe {
            libloading::os::windows::Library::load_with_flags(
                &path,
                0x100 | 0x1000, // LOAD_LIBRARY_SEARCH_DLL_LOAD_DIR | DEFAULT_DIRS
            )
            .map(Into::into)
        };
        #[cfg(not(target_os = "windows"))]
        let library = unsafe { Library::new(&path) };
        match library
            .map_err(anyhow::Error::from)
            .and_then(|lib| unsafe { Api::bind(lib, core) })
        {
            Ok(api) => return Ok(API.get_or_init(|| api)),
            Err(err) => failure = Some(err),
        }
    }
    match failure {
        Some(error) => Err(error).context("Could not load VLC 3"),
        None => bail!("Install VLC 3 or provide the LibVLC runtime to play local files."),
    }
}

#[derive(Clone, PartialEq, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Chapter {
    #[serde(default)]
    pub manual: bool,
    pub title: String,
    pub start_ms: i64,
    pub end_ms: Option<i64>,
}

impl Chapter {
    pub fn skip_label(&self) -> Option<&'static str> {
        // Match explicit author labels, including the names supported by
        // Electron's CHAPTER_LABELS. An ordinary chapter is never inferred.
        match self.title.trim().to_lowercase().as_str() {
            "intro" | "introduction" | "opening" | "opening credits" | "op" => Some("Skip intro"),
            "credits" | "end credits" | "closing credits" | "production credits" => {
                Some("Skip credits")
            }
            "preview" => Some("Skip preview"),
            "outro" | "ending" | "ending theme" | "closing theme" | "ed" => Some("Skip outro"),
            "recap" | "previously" | "previously on" | "summary" | "last episode" => {
                Some("Skip recap")
            }
            _ => None,
        }
    }
}
#[derive(Clone, Default, PartialEq)]
pub struct State {
    pub phase: Phase,
    pub chapters: Arc<[Chapter]>,
    pub time: i64,
    pub duration: i64,
    pub seekable: bool,
    pub volume: i32,
    pub audio_delay: i64,
    pub subtitle_delay: i64,
    pub muted: bool,
    pub speed: f32,
    pub audio: Vec<(i32, String)>,
    pub audio_id: i32,
    pub subtitles: Vec<(i32, String)>,
    pub subtitle_id: i32,
}

#[derive(Clone, Copy, Default, Eq, PartialEq)]
pub enum Phase {
    #[default]
    Opening,
    Playing,
    Paused,
    Buffering,
    Ended,
}

pub enum Control {
    Pause,
    SetPaused(bool),
    Episode(bool),
    Seek(i64),
    Skip(i64),
    Volume(i32),
    Mute,
    Rate(f32),
    Audio(i32),
    Subtitles(i32),
    AddSubtitles(PathBuf, Option<tempfile::TempPath>),
    Delay { audio: bool, offset: i64 },
}

pub enum Update {
    State(State),
    Notice(String),
    Episode(bool),
    Failed {
        message: String,
        decoder_started: bool,
    },
    SeekHls(i64),
}

#[derive(Clone)]
pub enum Source {
    File(PathBuf),
    Relay(url::Url),
    Stream(Arc<server::Stream>),
    Hls(url::Url, Arc<server::Stream>, i64, i64),
}

struct Player {
    api: &'static Api,
    player: Handle,
    instance: Handle,
    _input: Option<Box<server::Input>>,
    chapter_key: Option<(i32, i32)>,
    waiting_for_video: Option<Instant>,
    chapters: Arc<[Chapter]>,
}

fn file_url(path: &Path) -> Result<CString> {
    ensure!(
        path.is_file(),
        "This file no longer exists or cannot be read."
    );
    let uri =
        url::Url::from_file_path(path).map_err(|_| anyhow!("Select an absolute file path."))?;
    Ok(CString::new(uri.as_str())?)
}

impl Player {
    fn open(source: &Source, _surface: &Surface, captions: Captions) -> Result<Self> {
        let file = match source {
            Source::File(path) => Some(file_url(path)?),
            Source::Relay(url) | Source::Hls(url, ..) => Some(CString::new(url.as_str())?),
            _ => None,
        };
        let mut input = match source {
            Source::Stream(stream) => Some(server::Input::new(stream.clone())?),
            _ => None,
        };
        let api = load()?;
        let mut args = vec![c"--quiet".as_ptr(), c"--no-video-title-show".as_ptr()];
        match captions {
            Captions::Standard => {}
            Captions::Large => args.push(c"--freetype-rel-fontsize=13".as_ptr()),
            Captions::HighContrast => args.extend([
                c"--freetype-rel-fontsize=16".as_ptr(),
                c"--freetype-background-opacity=255".as_ptr(),
                c"--freetype-bold".as_ptr(),
            ]),
        }
        if cfg!(target_os = "macos") {
            args.push(c"--vout=macosx".as_ptr());
        }
        // Each handle is either transferred into Player or released below.
        unsafe {
            let instance = (api.new)(args.len() as c_int, args.as_ptr());
            ensure!(
                !instance.is_null(),
                "VLC could not initialize. Check the VLC plug-ins directory."
            );
            let media = if let Some(input) = input.as_deref_mut() {
                (api.media_new_callbacks)(
                    instance,
                    server::open,
                    server::read,
                    server::seek,
                    server::close,
                    (input as *mut server::Input).cast(),
                )
            } else {
                (api.media_new_location)(instance, file.as_ref().expect("file input").as_ptr())
            };
            if media.is_null() {
                (api.release)(instance);
                bail!("VLC could not open this file.");
            }
            let player = (api.media_player_new_from_media)(media);
            (api.media_release)(media);
            if player.is_null() {
                (api.release)(instance);
                bail!("VLC could not create a media player.");
            }
            let session = Self {
                api,
                player,
                instance,
                _input: input,
                chapter_key: None,
                waiting_for_video: None,
                chapters: Arc::default(),
            };
            #[cfg(target_os = "macos")]
            (api.media_player_set_nsobject)(player, _surface.address as Handle);
            ensure!(
                (api.media_player_play)(player) == 0,
                "VLC could not start playback."
            );
            Ok(session)
        }
    }

    unsafe fn tracks(&self, head: *mut TrackDescription) -> Vec<(i32, String)> {
        let mut tracks = Vec::new();
        let mut current = head;
        unsafe {
            while let Some(item) = current.as_ref() {
                let name = if item.id == -1 {
                    "Off".to_owned()
                } else if item.name.is_null() {
                    format!("Track {}", item.id)
                } else {
                    CStr::from_ptr(item.name).to_string_lossy().into_owned()
                };
                tracks.push((item.id, name));
                current = item.next;
            }
            if !head.is_null() {
                (self.api.track_description_list_release)(head);
            }
        }
        tracks
    }

    fn refresh_chapters(&mut self) {
        unsafe {
            let title = (self.api.media_player_get_title)(self.player);
            let count = (self.api.media_player_get_chapter_count)(self.player);
            if self.chapter_key == Some((title, count)) {
                return;
            }
            if !(1..=10_000).contains(&count) {
                self.chapters = Arc::default();
                return;
            }
            let mut list = std::ptr::null_mut();
            let length =
                (self.api.media_player_get_full_chapter_descriptions)(self.player, -1, &mut list);
            if length <= 0 || list.is_null() {
                return;
            }
            let mut chapters = Vec::new();
            for entry in std::slice::from_raw_parts(list, length.min(10_000) as usize) {
                let Some(chapter) = entry.as_ref() else {
                    continue;
                };
                if chapter.start < 0 {
                    continue;
                }
                let title = if chapter.title.is_null() {
                    String::new()
                } else {
                    CStr::from_ptr(chapter.title).to_string_lossy().into_owned()
                };
                chapters.push(Chapter {
                    manual: false,
                    title,
                    start_ms: chapter.start,
                    end_ms: (chapter.duration > 0)
                        .then(|| chapter.start.saturating_add(chapter.duration)),
                });
            }
            (self.api.chapter_descriptions_release)(list, length as u32);
            chapters.sort_by_key(|c| c.start_ms);
            self.chapter_key = Some((title, count));
            self.chapters = chapters.into();
        }
    }

    fn state(&mut self) -> Result<State> {
        self.refresh_chapters();
        let p = self.player;
        let a = self.api;
        unsafe {
            let phase = match (a.media_player_get_state)(p) {
                2 => Phase::Buffering,
                3 => Phase::Playing,
                4 => Phase::Paused,
                5 | 6 => Phase::Ended,
                7 => bail!("VLC could not play this file."),
                _ => Phase::Opening,
            };
            if phase == Phase::Playing
                && (a.video_get_track_count)(p) > 0
                && (a.video_get_track)(p) >= 0
                && (a.media_player_has_vout)(p) == 0
            {
                if self
                    .waiting_for_video
                    .get_or_insert_with(Instant::now)
                    .elapsed()
                    > Duration::from_secs(10)
                {
                    bail!("VLC could not render the selected video track.");
                }
            } else {
                self.waiting_for_video = None;
            }
            Ok(State {
                phase,
                chapters: self.chapters.clone(),
                time: (a.media_player_get_time)(p).max(0),
                duration: (a.media_player_get_length)(p).max(0),
                seekable: (a.media_player_is_seekable)(p) != 0,
                volume: (a.audio_get_volume)(p).max(0),
                audio_delay: (a.audio_get_delay)(p) / 1000,
                subtitle_delay: (a.video_get_spu_delay)(p) / 1000,
                muted: (a.audio_get_mute)(p) > 0,
                speed: (a.media_player_get_rate)(p),
                audio: self.tracks((a.audio_get_track_description)(p)),
                audio_id: (a.audio_get_track)(p),
                subtitles: self.tracks((a.video_get_spu_description)(p)),
                subtitle_id: (a.video_get_spu)(p),
            })
        }
    }

    fn control(&self, cmd: Control) -> Result<()> {
        let p = self.player;
        let a = self.api;
        unsafe {
            match cmd {
                Control::Episode(_) => {} // Routed by the playback worker.
                Control::Pause => (a.media_player_pause)(p),
                Control::SetPaused(paused) => (a.media_player_set_pause)(p, i32::from(paused)),
                Control::Seek(time) => self.seek(time),
                Control::Skip(amount) => {
                    self.seek((a.media_player_get_time)(p).saturating_add(amount))
                }
                Control::Delay { audio, offset } => {
                    let (read, set) = if audio {
                        (a.audio_get_delay, a.audio_set_delay)
                    } else {
                        (a.video_get_spu_delay, a.video_set_spu_delay)
                    };
                    let micros = read(p)
                        .saturating_add(offset * 1000)
                        .clamp(-10_000_000, 10_000_000);
                    ensure!(set(p, micros) == 0, "Could not adjust track timing.");
                }
                Control::Mute => (a.audio_toggle_mute)(p),
                Control::Volume(v) => {
                    ensure!(
                        (a.audio_set_volume)(p, ((a.audio_get_volume)(p) + v).clamp(0, 100)) == 0,
                        "Could not change the volume."
                    );
                }
                Control::Rate(rate) => {
                    ensure!(
                        (a.media_player_set_rate)(p, rate) == 0,
                        "This file does not support the selected speed."
                    );
                }
                Control::Audio(id) => {
                    ensure!(
                        (a.audio_set_track)(p, id) == 0,
                        "Could not switch audio tracks."
                    );
                }
                Control::Subtitles(id) => {
                    ensure!((a.video_set_spu)(p, id) == 0, "Could not switch subtitles.");
                }
                Control::AddSubtitles(path, _) => {
                    let uri = file_url(&path)?;
                    ensure!(
                        (a.media_player_add_slave)(p, 0, uri.as_ptr(), true) == 0,
                        "VLC could not open these subtitles."
                    );
                }
            }
        }
        Ok(())
    }

    fn seek(&self, time: i64) {
        unsafe {
            if (self.api.media_player_is_seekable)(self.player) != 0 {
                let duration = (self.api.media_player_get_length)(self.player);
                let upper = if duration > 0 { duration } else { i64::MAX };
                (self.api.media_player_set_time)(self.player, time.clamp(0, upper));
            }
        }
    }
}

impl Drop for Player {
    fn drop(&mut self) {
        // VLC can wait for its main-thread view during stop. This destructor
        // only runs on the worker; the UI never joins that thread.
        unsafe {
            (self.api.media_player_stop)(self.player);
            (self.api.media_player_release)(self.player);
            (self.api.release)(self.instance);
        }
    }
}

pub(super) trait Decoder {
    fn state(&mut self) -> Result<State>;
    fn control(&mut self, command: Control) -> Result<()>;
}

impl Decoder for Player {
    fn state(&mut self) -> Result<State> {
        Player::state(self)
    }
    fn control(&mut self, command: Control) -> Result<()> {
        Player::control(self, command)
    }
}

struct Playback<'a> {
    decoder_started: bool,
    source: &'a Source,
    controls: mpsc::Receiver<Control>,
    events: async_channel::Sender<Update>,
    history: Option<Resume>,
    subtitle_files: Vec<tempfile::TempPath>,
    last: State,
}

impl Playback<'_> {
    fn drive(&mut self, player: &mut dyn Decoder) -> Result<()> {
        self.decoder_started = true;
        let mut resume = if matches!(self.source, Source::Hls(..)) {
            0
        } else {
            self.last.time
        };
        let mut restore_paused = self.last.phase == Phase::Paused;
        let mut previous = None;
        let opened = Instant::now();
        let mut played = false;
        loop {
            let mut next = player.state()?;
            if let Source::Hls(_, stream, offset, duration) = self.source {
                if next.phase == Phase::Ended
                    && !stream.end_list.load(std::sync::atomic::Ordering::Acquire)
                {
                    bail!("The HLS stream stopped before its final segment.");
                }
                next.time = offset.saturating_add(next.time.max(0)).min(*duration);
                next.duration = *duration;
                next.seekable = matches!(next.phase, Phase::Playing | Phase::Paused);
                if next.phase == Phase::Ended
                    && next.time.max(self.last.time).saturating_add(10_000) < *duration
                {
                    bail!("The decoder stopped before the end of the title.");
                }
            }
            if matches!(next.phase, Phase::Playing | Phase::Paused) {
                played = true;
            }
            if !played && (next.phase == Phase::Ended || opened.elapsed() > Duration::from_secs(45))
            {
                bail!("The decoder could not start this stream.");
            }
            if let Source::Stream(stream) | Source::Hls(_, stream, ..) = self.source
                && stream.failed()
            {
                bail!("The server media connection was interrupted.");
            }
            if resume > 0 && next.seekable {
                player.control(Control::Seek(resume))?;
                resume = 0;
            } else if resume == 0
                && let Some(history) = &mut self.history
            {
                history.update(&next);
            }
            if restore_paused && next.phase == Phase::Playing {
                player.control(Control::SetPaused(true))?;
                restore_paused = false;
            }
            let ended = next.phase == Phase::Ended;
            if next.time > 0 || next.phase == Phase::Paused {
                self.last = next.clone();
            }
            if previous.as_ref() != Some(&next) {
                previous = Some(next.clone());
                if self.events.send_blocking(Update::State(next)).is_err() {
                    return Ok(());
                }
            }
            if ended {
                return Ok(());
            }
            match self.controls.recv_timeout(Duration::from_millis(250)) {
                Ok(Control::Episode(next)) => {
                    if self.events.send_blocking(Update::Episode(next)).is_err() {
                        return Ok(());
                    }
                }
                Ok(Control::Seek(position)) if matches!(self.source, Source::Hls(..)) => {
                    let _ = self.events.send_blocking(Update::SeekHls(position));
                    return Ok(());
                }
                Ok(Control::Skip(delta)) if matches!(self.source, Source::Hls(..)) => {
                    let _ = self
                        .events
                        .send_blocking(Update::SeekHls(self.last.time.saturating_add(delta)));
                    return Ok(());
                }
                Ok(Control::AddSubtitles(path, Some(file))) => {
                    match player.control(Control::AddSubtitles(path, None)) {
                        Ok(()) => self.subtitle_files.push(file),
                        Err(error) => {
                            if self
                                .events
                                .send_blocking(Update::Notice(error.to_string()))
                                .is_err()
                            {
                                return Ok(());
                            }
                        }
                    }
                }
                Ok(cmd) => {
                    if let Err(error) = player.control(cmd)
                        && self
                            .events
                            .send_blocking(Update::Notice(error.to_string()))
                            .is_err()
                    {
                        return Ok(());
                    }
                }
                Err(mpsc::RecvTimeoutError::Disconnected) => return Ok(()),
                Err(mpsc::RecvTimeoutError::Timeout) => {}
            }
        }
    }
}

pub fn start(
    source: Source,
    surface: Surface,
    resume: i64,
    restore_paused: bool,
    captions: Captions,
) -> Result<(mpsc::Sender<Control>, async_channel::Receiver<Update>)> {
    let (control, commands) = mpsc::channel();
    let (events, updates) = async_channel::bounded(2);
    std::thread::Builder::new()
        .name("loom-local-playback".into())
        .spawn(move || {
            // Serialize the hardware decoders across source switches. Teardown is
            // allowed to dispatch to AppKit; the main thread never joins a worker.
            static PLAYBACK: Mutex<()> = Mutex::new(());
            let _exclusive = PLAYBACK.lock().unwrap_or_else(|e| e.into_inner());
            if events.is_closed() {
                return;
            }
            let history = match &source {
                Source::File(path) => Resume::for_file(path),
                _ => None,
            };
            let mut playback = Playback {
                decoder_started: false,
                source: &source,
                controls: commands,
                events,
                last: State {
                    time: if resume > 0 {
                        resume
                    } else {
                        history.as_ref().map_or(0, |record| record.position)
                    },
                    phase: if restore_paused {
                        Phase::Paused
                    } else {
                        Phase::Opening
                    },
                    ..Default::default()
                },
                history,
                subtitle_files: Vec::new(),
            };
            let result = Player::open(&source, &surface, captions)
                .and_then(|mut player| playback.drive(&mut player));
            #[cfg(target_os = "macos")]
            let result = result.or_else(|vlc_error| {
                if playback.events.is_closed()
                    || matches!(&source, Source::Stream(stream)|Source::Hls(_,stream,..) if stream.failed())
                {
                    return Err(vlc_error);
                }
                let mut player = super::mpv::Player::open(&source, &surface, captions)
                    .map_err(|error| anyhow!("{vlc_error:#} {error:#}"))?;
                playback.drive(&mut player)
            });
            if let Err(error) = result {
                let _ = playback
                    .events
                    .send_blocking(Update::Failed {message: format!("{error:#}"), decoder_started: playback.decoder_started});
            }
            drop(surface);
        })?;
    Ok((control, updates))
}
