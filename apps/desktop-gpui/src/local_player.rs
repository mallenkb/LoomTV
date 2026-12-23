#[path = "local_player_controls.rs"]
mod controls;
#[path = "local_player_history.rs"]
mod history;
#[path = "local_player_hls.rs"]
mod hls;
#[cfg(target_os = "macos")]
#[path = "local_player_media_keys.rs"]
mod media_keys;
#[cfg(target_os = "macos")]
#[path = "local_player_mpv.rs"]
mod mpv;
use crate::theme;
#[path = "local_player_server.rs"]
mod server;
#[path = "local_player_subtitles.rs"]
mod subtitles;
#[path = "local_player_surface.rs"]
mod surface;
#[path = "local_player_vlc.rs"]
mod vlc;

use controls::{Chrome, Panel};
use gpui::{
    Bounds, Context, Div, InteractiveElement, IntoElement, ParentElement, PathPromptOptions,
    Pixels, Render, SharedString, StatefulInteractiveElement, Styled, Task, Window, div,
};
use std::{cell::Cell, path::PathBuf, rc::Rc, sync::mpsc};
use surface::Surface;
use vlc::{Control, Phase, State, Update};

use crate::{discover::PlaybackSubtitles, sidecar::PlaybackRelay};
use gpui::{AppContext as _, EventEmitter};
pub use server::ServerSource;
use std::{
    sync::Arc,
    time::{Duration, Instant},
};
pub use vlc::prepare_runtime_environment;

struct RelayPlayback {
    helper: PlaybackRelay,
    title: String,
    subtitles: Option<PlaybackSubtitles>,
    subtitle_key: Option<String>,
}

struct Marker {
    start: i64,
    end: i64,
    label: &'static str,
    manual: bool,
}
struct CatalogPlayback {
    request: u64,
    id: String,
    revision: u64,
    title: String,
    subtitle_key: Option<String>,
    stream: Arc<server::Stream>,
    hls: Option<(hls::Relay, i64, i64)>,
    seeking: bool,
    reported: Option<Instant>,
    last_time: i64,
    last_duration: i64,
    previous: Option<String>,
    next: Option<String>,
    autoplay: bool,
    saving_autoplay: bool,
    chapters: Vec<vlc::Chapter>,
}

pub struct ServerEvent {
    pub request: u64,
    revision: u64,
    kind: &'static str,
    position: i64,
    duration: i64,
}

impl ServerEvent {
    pub fn detail(&self) -> serde_json::Value {
        serde_json::json!({"request":self.request,"revision":self.revision,"kind":self.kind,
            "position": self.position as f64 / 1000., "duration": self.duration as f64 / 1000.})
    }
}
impl EventEmitter<ServerEvent> for LocalPlayer {}

pub struct LocalPlayer {
    path: Option<PathBuf>,
    download_lease: Option<String>,
    focus: gpui::FocusHandle,
    captions: history::Captions,
    panel: Option<Panel>,
    subtitle_panel: Option<gpui::Entity<subtitles::Panel>>,
    subtitle_events: Option<gpui::Subscription>,
    chapter_page: Option<usize>,
    #[cfg(target_os = "macos")]
    now_playing: Option<media_keys::NowPlaying>,
    relay: Option<RelayPlayback>,
    catalog: Option<CatalogPlayback>,
    pending: bool,
    commands: Option<mpsc::Sender<Control>>,
    surface: Option<Surface>,
    updates: Option<Task<()>>,
    state: State,
    notice: Option<String>,
    generation: u64,
    seek_bounds: Rc<Cell<Option<Bounds<Pixels>>>>,
    remaining_time: bool,
    chrome: Chrome,
    // Set by a host that leaves the native video viewport transparent.
    pub(crate) overlay_layout: bool,
    #[cfg(target_os = "macos")]
    video_host: Option<Rc<video_host::Host>>,
    preview: controls::Previews,
    text_tracks: subtitles::TextTracks,
    subtitle_style: subtitles::Appearance,
    remembered_subtitle: Option<i32>,
    marker_bands: Arc<[Marker]>,
    episode_list: controls::Episodes,
    heading: SharedString,
    pause_title: SharedString,
    episode_detail: Option<SharedString>,
    rating: Option<SharedString>,
}

impl LocalPlayer {
    pub fn new(cx: &mut Context<Self>) -> Self {
        Self {
            path: None,
            download_lease: None,
            focus: cx.focus_handle(),
            captions: history::Captions::load(),
            panel: None,
            subtitle_panel: None,
            subtitle_events: None,
            chapter_page: None,
            #[cfg(target_os = "macos")]
            now_playing: None,
            relay: None,
            catalog: None,
            pending: false,
            commands: None,
            surface: None,
            updates: None,
            state: State::default(),
            notice: None,
            generation: 0,
            seek_bounds: Rc::default(),
            remaining_time: false,
            chrome: Chrome::new(cx),
            // Electron layout: video fills the window under the GPUI layer and
            // the controls float over it.
            overlay_layout: true,
            #[cfg(target_os = "macos")]
            video_host: None,
            preview: Default::default(),
            text_tracks: Default::default(),
            subtitle_style: subtitles::Appearance::load(),
            remembered_subtitle: None,
            marker_bands: Arc::default(),
            episode_list: Default::default(),
            heading: "Local player".into(),
            pause_title: SharedString::default(),
            episode_detail: None,
            rating: None,
        }
    }

    pub fn has_device_source(&self) -> bool {
        self.path.is_some() || self.relay.is_some()
    }

    pub fn has_relay_source(&self) -> bool {
        self.relay.is_some()
    }

    pub fn open_file(&mut self, path: PathBuf, cx: &mut Context<Self>) {
        self.deactivate(cx);
        self.download_lease = None;
        self.path = Some(path);
        self.state = State::default();
        self.pending = true;
    }

    pub fn open_download(&mut self, path: PathBuf, lease: String, cx: &mut Context<Self>) {
        self.open_file(path, cx);
        self.download_lease = Some(lease);
    }

    pub fn download_lease(&self) -> Option<&str> {
        self.download_lease.as_deref()
    }

    pub fn open_relay(
        &mut self,
        relay: PlaybackRelay,
        title: String,
        subtitles: Option<PlaybackSubtitles>,
        subtitle_key: Option<String>,
        cx: &mut Context<Self>,
    ) -> anyhow::Result<()> {
        use url::Host;
        let address = relay.address();
        let loopback = matches!(address.host(), Some(Host::Ipv4(ip)) if ip.is_loopback())
            || matches!(address.host(), Some(Host::Ipv6(ip)) if ip.is_loopback());
        anyhow::ensure!(
            address.scheme() == "http"
                && loopback
                && address.port().is_some()
                && address.username().is_empty()
                && address.password().is_none()
                && address.fragment().is_none(),
            "Invalid local relay address."
        );
        self.deactivate(cx);
        self.download_lease = None;
        self.path = None;
        self.relay = Some(RelayPlayback {
            helper: relay,
            title,
            subtitles,
            subtitle_key,
        });
        self.state = State::default();
        self.pending = true;
        cx.notify();
        Ok(())
    }

    pub fn open_server(
        &mut self,
        source: ServerSource,
        origin: &url::Url,
        cx: &mut Context<Self>,
    ) -> anyhow::Result<()> {
        let capability = source.capability(origin)?;
        let hls = source.hls_session.is_some();
        let offset = (source.offset * 1000.) as i64;
        let duration = (source.duration * 1000.) as i64;
        let mut chapters = source.chapters;
        if let Some(chapters) = &mut chapters {
            chapters.truncate(10_000);
            chapters.retain(|c| c.start_ms >= 0 && c.end_ms.is_none_or(|end| end > c.start_ms));
            chapters.sort_by_key(|c| c.start_ms);
        }
        if let Some(current) = &mut self.catalog
            && current.request == source.request
        {
            anyhow::ensure!(
                current.id == source.id,
                "Playback renewal references a different title."
            );
            if source.revision < current.revision {
                return Ok(());
            }
            current.previous = source.previous;
            current.subtitle_key = source.subtitle_key;
            current.next = source.next;
            current.autoplay = source.autoplay;
            current.saving_autoplay = false;
            if let Some(chapters) = chapters {
                current.chapters = chapters;
                self.marker_bands = Self::bands(&current.chapters, self.state.duration);
            }
            cx.notify();
            if source.revision <= current.revision {
                if source.revision == current.revision {
                    current.stream.rotate(capability)?;
                    if hls && source.replan && !current.seeking {
                        self.seek_hls(self.state.time, cx);
                    }
                }
                return Ok(());
            }
            // A fresh plan can select different bytes. Re-open the decoder at
            // the last position, even when the logical media ID is unchanged.
            let stream = server::Stream::new(capability);
            let relay = if hls {
                Some((hls::Relay::new(stream.clone())?, offset, duration))
            } else {
                None
            };
            let mut current = self.catalog.take().expect("active catalog playback");
            current.stream.close();
            current.stream = stream;
            current.hls = relay;
            current.seeking = false;
            current.revision = source.revision;
            current.reported = None;
            self.deactivate(cx);
            self.state.time = if hls { offset } else { current.last_time };
            self.catalog = Some(current);
            self.pending = true;
            return Ok(());
        }
        self.deactivate(cx);
        self.download_lease = None;
        self.path = None;
        let resume = if hls {
            offset
        } else if source.resume.is_finite() {
            (source.resume.max(0.) * 1000.) as i64
        } else {
            0
        };
        let stream = server::Stream::new(capability);
        let relay = if hls {
            Some((hls::Relay::new(stream.clone())?, offset, duration))
        } else {
            None
        };
        self.catalog = Some(CatalogPlayback {
            request: source.request,
            revision: source.revision,
            id: source.id,
            title: source.title,
            subtitle_key: source.subtitle_key,
            stream,
            hls: relay,
            seeking: false,
            reported: None,
            last_time: resume,
            last_duration: 0,
            previous: source.previous,
            next: source.next,
            autoplay: source.autoplay,
            saving_autoplay: false,
            chapters: chapters.unwrap_or_default(),
        });
        self.state = State {
            time: resume,
            ..Default::default()
        };
        self.pending = true;
        cx.notify();
        Ok(())
    }

    fn report(&mut self, kind: &'static str, cx: &mut Context<Self>) {
        let Some(session) = self.catalog.as_mut() else {
            return;
        };
        if self.state.duration > 0 {
            session.last_duration = self.state.duration;
        }
        if self.state.phase == Phase::Ended && session.last_duration > 0 {
            session.last_time = session.last_duration;
        } else if self.state.time > 0 || (self.state.phase == Phase::Paused && self.state.seekable)
        {
            session.last_time = self.state.time;
        }
        let now = Instant::now();
        if kind == "progress"
            && session
                .reported
                .is_some_and(|time| now.duration_since(time) < Duration::from_secs(10))
        {
            return;
        }
        session.reported = Some(now);
        cx.emit(ServerEvent {
            request: session.request,
            revision: session.revision,
            kind,
            position: session.last_time,
            duration: session.last_duration,
        });
        if matches!(
            kind,
            "stop" | "ended" | "fallback" | "transcode" | "next" | "previous"
        ) {
            session.stream.close();
            self.catalog = None;
        }
    }

    fn seek_hls(&mut self, target: i64, cx: &mut Context<Self>) {
        let Some(session) = self.catalog.as_mut() else {
            return;
        };
        let Some((_, _, duration)) = &session.hls else {
            return;
        };
        if session.seeking {
            return;
        }
        session.seeking = true;
        let target = target.clamp(0, duration.saturating_sub(1000).max(0));
        cx.emit(ServerEvent {
            request: session.request,
            revision: session.revision,
            kind: "hlsSeek",
            position: target,
            duration: *duration,
        });
        self.generation = self.generation.wrapping_add(1);
        self.commands = None;
        self.updates = None;
        session.stream.close();
        if let Some(surface) = self.surface.take() {
            surface.detach();
        }
        self.notice = Some("Seeking…".into());
        cx.notify();
    }

    pub fn clear_source(&mut self, cx: &mut Context<Self>) {
        self.deactivate(cx);
        self.download_lease = None;
        self.path = None;
        self.state = State::default();
        self.seek_bounds.set(None);
    }

    pub fn deactivate(&mut self, cx: &mut Context<Self>) {
        self.chrome.reset();
        self.preview.clear(cx);
        self.text_tracks = Default::default();
        self.episode_list = Default::default();
        self.marker_bands = Arc::default();
        self.remembered_subtitle = None;
        self.panel = None;
        self.subtitle_events = None;
        self.subtitle_panel = None;
        self.report("stop", cx);
        self.relay = None;
        self.generation = self.generation.wrapping_add(1);
        self.pending = false;
        self.chapter_page = None;
        self.commands = None;
        self.updates = None;
        #[cfg(target_os = "macos")]
        {
            self.now_playing = None;
        }
        if let Some(surface) = self.surface.take() {
            surface.detach();
        }
        #[cfg(target_os = "macos")]
        {
            self.video_host = None;
        }
        self.notice = None;
        cx.notify();
    }

    fn start(&mut self, window: &mut Window, cx: &mut Context<Self>) -> anyhow::Result<()> {
        self.pending = false;
        let source = if let Some(catalog) = &self.catalog {
            if let Some((relay, offset, duration)) = &catalog.hls {
                vlc::Source::Hls(
                    relay.address.clone(),
                    catalog.stream.clone(),
                    *offset,
                    *duration,
                )
            } else {
                vlc::Source::Stream(catalog.stream.clone())
            }
        } else if let Some(relay) = &self.relay {
            vlc::Source::Relay(relay.helper.address().clone())
        } else if let Some(path) = &self.path {
            vlc::Source::File(path.clone())
        } else {
            return Ok(());
        };
        let resume = if self.state.phase == Phase::Ended {
            0
        } else {
            self.state.time
        };
        let restore_paused = self.catalog.is_some() && self.state.phase == Phase::Paused;
        self.state = State::default();
        self.notice = None;
        self.cache_heading(window, cx);
        let surface = Surface::new(window)?;
        #[cfg(target_os = "macos")]
        {
            self.video_host = Some(Rc::new(video_host::Host::install(&surface, self.overlay_layout)?));
        }
        let result = vlc::start(
            source,
            surface.clone(),
            resume,
            restore_paused,
            self.captions,
        );
        if result.is_err() {
            surface.detach();
        }
        let (commands, updates) = result?;
        self.focus.focus(window);
        self.commands = Some(commands);
        self.surface = Some(surface);
        self.wake_chrome(cx);
        let generation = self.generation;
        self.updates = Some(cx.spawn(async move |this, cx| {
            while let Ok(update) = updates.recv().await {
                let _ = this.update(cx, |this, cx| {
                    if this.generation != generation {
                        return;
                    }
                    match update {
                        Update::State(state) => {
                            let ended = state.phase == Phase::Ended;
                            let paused =
                                state.phase == Phase::Paused && this.state.phase != Phase::Paused;
                            if !Arc::ptr_eq(&this.state.chapters, &state.chapters)
                                || this.state.duration != state.duration
                            {
                                let chapters = this
                                    .catalog
                                    .as_ref()
                                    .map(|s| s.chapters.as_slice())
                                    .filter(|v| !v.is_empty())
                                    .unwrap_or(&state.chapters);
                                this.marker_bands = Self::bands(chapters, state.duration);
                            }
                            let phase_changed = this.state.phase != state.phase;
                            this.state = state;
                            if phase_changed {
                                this.wake_chrome(cx);
                            }
                            #[cfg(target_os = "macos")]
                            this.update_now_playing();
                            if ended || paused || this.state.phase == Phase::Playing {
                                this.report(
                                    if ended
                                        && this
                                            .catalog
                                            .as_ref()
                                            .is_some_and(|s| s.autoplay && s.next.is_some())
                                    {
                                        "next"
                                    } else if ended {
                                        "ended"
                                    } else if paused {
                                        "paused"
                                    } else {
                                        "progress"
                                    },
                                    cx,
                                );
                            }
                            if ended {
                                this.finish(cx);
                            }
                        }
                        Update::Episode(next) => {
                            if this.catalog.as_ref().is_some_and(|s| {
                                if next {
                                    s.next.is_some()
                                } else {
                                    s.previous.is_some()
                                }
                            }) {
                                this.jump_episode(if next { "next" } else { "previous" }, cx);
                            }
                        }
                        Update::SeekHls(target) => this.seek_hls(target, cx),
                        Update::Notice(message) => this.notice = Some(message),
                        Update::Failed {
                            message,
                            decoder_started,
                        } => {
                            let can_retry = decoder_started
                                && this
                                    .catalog
                                    .as_ref()
                                    .is_some_and(|session| session.hls.is_none());
                            this.report(if can_retry { "transcode" } else { "fallback" }, cx);
                            this.notice = Some(message);
                            this.finish(cx);
                        }
                    }
                    cx.notify();
                });
            }
        }));
        Ok(())
    }

    #[cfg(target_os = "macos")]
    fn update_now_playing(&mut self) {
        if !matches!(
            self.state.phase,
            Phase::Playing | Phase::Paused | Phase::Buffering
        ) {
            return;
        }
        if self.now_playing.is_none()
            && let Some(sender) = &self.commands
        {
            let title = self
                .catalog
                .as_ref()
                .map(|catalog| catalog.title.as_str())
                .or_else(|| self.relay.as_ref().map(|relay| relay.title.as_str()))
                .or_else(|| self.path.as_ref()?.file_name()?.to_str())
                .unwrap_or("Loom");
            self.now_playing = media_keys::NowPlaying::new(title, sender.clone());
        }
        if let Some(session) = &mut self.now_playing {
            session.update(
                &self.state,
                self.catalog.as_ref().is_some_and(|s| s.previous.is_some()),
                self.catalog.as_ref().is_some_and(|s| s.next.is_some()),
            );
        }
    }

    fn finish(&mut self, cx: &mut Context<Self>) {
        self.chrome.reset();
        self.preview.clear(cx);
        self.text_tracks = Default::default();
        #[cfg(target_os = "macos")]
        {
            self.video_host = None;
        }
        self.panel = None;
        self.subtitle_events = None;
        self.subtitle_panel = None;
        #[cfg(target_os = "macos")]
        {
            self.now_playing = None;
        }
        self.commands = None;
        if let Some(surface) = self.surface.take() {
            surface.detach();
        }
        self.relay = None;
    }

    fn pick(&mut self, subtitles: bool, cx: &mut Context<Self>) {
        let result = cx.prompt_for_paths(PathPromptOptions {
            files: true,
            directories: false,
            multiple: false,
            prompt: Some(
                if subtitles {
                    "Open subtitles"
                } else {
                    "Open media file"
                }
                .into(),
            ),
        });
        let generation = self.generation;
        cx.spawn(async move |this, cx| {
            let Ok(result) = result.await else { return };
            let _ = this.update(cx, |this, cx| {
                if generation != this.generation {
                    return;
                }
                match result {
                    Ok(Some(paths)) => {
                        if let Some(path) = paths.into_iter().next() {
                            if subtitles {
                                this.add_subtitle_file(path, None, cx);
                            } else {
                                this.open_file(path, cx);
                            }
                        }
                    }
                    Ok(None) => {}
                    Err(error) => {
                        this.notice = Some(error.to_string());
                        cx.notify();
                    }
                }
            });
        })
        .detach();
    }

    fn send(&mut self, command: Control, cx: &mut Context<Self>) {
        self.notice = None;
        if let Some(tx) = &self.commands
            && tx.send(command).is_err()
        {
            self.finish(cx);
            self.notice = Some("Playback stopped.".into());
        }
        cx.notify();
    }

    fn button(
        id: impl Into<gpui::ElementId>,
        label: impl Into<SharedString>,
        cx: &Context<Self>,
        action: impl Fn(&mut Self, &mut Window, &mut Context<Self>) + 'static,
    ) -> gpui::Stateful<Div> {
        div()
            .id(id)
            .focusable()
            .tab_stop(true)
            .rounded_md()
            .px_3()
            .py_1()
            .bg(theme::control_veil())
            .hover(|s| s.bg(gpui::white().opacity(0.16)))
            .focus(|s| s.border_1().border_color(theme::accent()))
            .cursor_pointer()
            .text_sm()
            .child(label.into())
            .on_click(cx.listener(move |this, _, window, cx| action(this, window, cx)))
    }

    fn open_subtitles(&mut self, addon: bool, cx: &mut Context<Self>) {
        if self.subtitle_panel.is_some() {
            return;
        }
        let key = self
            .catalog
            .as_ref()
            .and_then(|catalog| catalog.subtitle_key.as_deref())
            .or_else(|| {
                self.relay
                    .as_ref()
                    .and_then(|relay| relay.subtitle_key.as_deref())
            });
        let source = if addon {
            self.relay
                .as_ref()
                .and_then(|relay| relay.subtitles.clone())
        } else {
            None
        };
        let panel = cx.new(|cx| subtitles::Panel::new(key, source, cx));
        self.subtitle_events = Some(cx.subscribe(&panel, |player, _, action, cx| {
            if let subtitles::Action::Apply(file) = action
                && let Some(file) = file.take()
            {
                player.add_subtitle_file(file.to_path_buf(), Some(file), cx);
            }
            player.subtitle_events = None;
            player.subtitle_panel = None;
            cx.notify();
        }));
        if addon {
            panel.update(cx, |panel, cx| panel.search(cx));
        }
        self.subtitle_panel = Some(panel);
        cx.notify();
    }

    fn bands(chapters: &[vlc::Chapter], duration: i64) -> Arc<[Marker]> {
        chapters
            .iter()
            .enumerate()
            .filter_map(|(i, c)| {
                let label = c.skip_label()?;
                let end = c
                    .end_ms
                    .or_else(|| chapters.get(i + 1).map(|c| c.start_ms))
                    .unwrap_or(duration);
                (end > c.start_ms).then_some(Marker {
                    start: c.start_ms,
                    end,
                    label,
                    manual: c.manual,
                })
            })
            .collect()
    }

    fn active_skip(&self) -> Option<(&'static str, i64)> {
        if !self.state.seekable {
            return None;
        }
        let time = self.state.time;
        let last = self.marker_bands.partition_point(|m| m.start <= time);
        self.marker_bands[..last]
            .iter()
            .rev()
            .filter(|m| time < m.end && m.end <= self.state.duration)
            .max_by_key(|m| (m.manual, m.start))
            .map(|m| (m.label, m.end))
    }

    fn chapters(&self) -> &[vlc::Chapter] {
        self.catalog
            .as_ref()
            .map(|s| s.chapters.as_slice())
            .filter(|chapters| !chapters.is_empty())
            .unwrap_or(&self.state.chapters)
    }

    fn jump_episode(&mut self, kind: &'static str, cx: &mut Context<Self>) {
        self.report(kind, cx);
        self.generation = self.generation.wrapping_add(1);
        self.finish(cx);
        self.notice = Some("Opening episode…".into());
        cx.notify();
    }

    fn chapter_controls(&self, cx: &Context<Self>) -> Div {
        let mut row = div().flex().flex_wrap().items_center().gap_2();
        let chapters = self.chapters();
        if self.state.seekable && !chapters.is_empty() {
            let index = chapters
                .partition_point(|c| c.start_ms <= self.state.time)
                .checked_sub(1);
            let page = index.unwrap_or(0) / 6;
            row = row.child(Self::button(
                "chapters",
                "Chapters",
                cx,
                move |this, _, cx| {
                    this.chapter_page = if this.chapter_page.is_some() {
                        None
                    } else {
                        Some(page)
                    };
                    cx.notify();
                },
            ));
        }
        row
    }

    fn chapter_picker(&self, page: usize, cx: &Context<Self>) -> Div {
        let chapters = self.chapters();
        let last = chapters.len().saturating_sub(1) / 6;
        let page = page.min(last);
        let mut row = div().flex().flex_wrap().items_center().gap_2();
        if page > 0 {
            row = row.child(Self::button(
                "prev-chapters",
                "Previous chapters",
                cx,
                move |this, _, cx| {
                    this.chapter_page = Some(page - 1);
                    cx.notify();
                },
            ));
        }
        for (index, chapter) in chapters.iter().enumerate().skip(page * 6).take(6) {
            let start = chapter.start_ms;
            let name = if chapter.title.is_empty() {
                format!("Chapter {}", index + 1)
            } else {
                chapter.title.clone()
            };
            row = row.child(Self::button(
                ("chapter", index),
                format!("{} · {name}", timestamp(start)),
                cx,
                move |this, _, cx| {
                    this.chapter_page = None;
                    this.send(Control::Seek(start), cx);
                },
            ));
        }
        if page < last {
            row = row.child(Self::button(
                "more-chapters",
                "More chapters",
                cx,
                move |this, _, cx| {
                    this.chapter_page = Some(page + 1);
                    cx.notify();
                },
            ));
        }
        row
    }

    fn key_down(&mut self, key: &gpui::KeyDownEvent, window: &mut Window, cx: &mut Context<Self>) {
        if key.keystroke.key == "tab" {
            self.chrome.keyboard_focus=true;
            self.wake_chrome(cx);
            if key.keystroke.modifiers.shift {
                window.focus_prev();
            } else {
                window.focus_next();
            }
            cx.stop_propagation();
            return;
        }
        if self
            .subtitle_panel
            .as_ref()
            .is_some_and(|panel| panel.read(cx).editing(window, cx))
        {
            return;
        }
        let modifiers = &key.keystroke.modifiers;
        if modifiers.control || modifiers.platform || modifiers.alt {
            return;
        }
        self.chrome.single_click = None;
        self.wake_chrome(cx);
        let k = key.keystroke.key.as_str();
        if k == "escape" || k == "backspace" {
            if self.subtitle_panel.take().is_some() {
                self.subtitle_events = None;
            } else if self.panel.take().is_some() {
                self.focus.focus(window);
            } else if k == "escape" && window.is_fullscreen() {
                window.toggle_fullscreen();
            } else {
                self.leave_player(window, cx);
            }
            window.prevent_default();
            cx.stop_propagation();
            cx.notify();
            return;
        }
        if self.commands.is_none() {
            return;
        }
        let command = match k {
            "space" if self.focus.is_focused(window) && !key.is_held => Control::Pause,
            "k" if !key.is_held => Control::Pause,
            "m" if !key.is_held => Control::Mute,
            "j" => Control::Skip(if modifiers.shift { -60_000 } else { -10_000 }),
            "l" => Control::Skip(if modifiers.shift { 60_000 } else { 15_000 }),
            "c" if !key.is_held => {
                self.toggle_captions(cx);
                cx.stop_propagation();
                return;
            }
            "left" => Control::Skip(if modifiers.shift { -30_000 } else { -10_000 }),
            "right" => Control::Skip(if modifiers.shift { 30_000 } else { 10_000 }),
            "up" => Control::Volume(5),
            "down" => Control::Volume(-5),
            "home" => Control::Seek(0),
            "end" => Control::Seek(self.state.duration),
            "[" => Control::Rate((self.state.speed - 0.25).clamp(0.25, 4.)),
            "]" => Control::Rate((self.state.speed + 0.25).clamp(0.25, 4.)),
            "r" => Control::Rate(1.),
            "f" if !key.is_held => {
                window.toggle_fullscreen();
                cx.stop_propagation();
                return;
            }
            digit if digit.len() == 1 && digit.as_bytes()[0].is_ascii_digit() => {
                Control::Seek(self.state.duration / 10 * i64::from(digit.as_bytes()[0] - b'0'))
            }
            _ => return,
        };
        window.prevent_default();
        cx.stop_propagation();
        self.send(command, cx);
    }
}

fn timestamp(ms: i64) -> String {
    let seconds = ms.max(0) / 1000;
    if seconds >= 3600 {
        format!(
            "{}:{:02}:{:02}",
            seconds / 3600,
            seconds / 60 % 60,
            seconds % 60
        )
    } else {
        format!("{}:{:02}", seconds / 60, seconds % 60)
    }
}

impl Drop for LocalPlayer {
    fn drop(&mut self) {
        if let Some(session) = &self.catalog {
            session.stream.close();
        }
        if let Some(surface) = self.surface.take() {
            surface.detach();
        }
    }
}

impl Render for LocalPlayer {
    fn render(&mut self, window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        if self.pending {
            self.focus.focus(window);
            if let Err(error) = self.start(window, cx) {
                self.report("fallback", cx);
                self.finish(cx);
                self.notice = Some(format!("{error:#}"));
            }
        }
        let active = self.commands.is_some();
        self.render_player(active, window, cx)
    }
}

// Let GPUI receive pointer events across the movie, including letterbox space.
// The decoder still owns the same NSView and uses its existing layout API.
#[cfg(target_os = "macos")]
mod video_host {
    use super::Surface;
    use anyhow::{Result, anyhow};
    use objc2::{MainThreadMarker, MainThreadOnly, define_class, rc::Retained};
    use objc2_app_kit::{NSAutoresizingMaskOptions as Mask, NSView, NSWindowOrderingMode};
    use objc2_foundation::{NSPoint, NSRect, NSSize};
    use objc2_app_kit::{NSVisualEffectView,NSVisualEffectState,NSVisualEffectMaterial,NSVisualEffectBlendingMode};
    use std::cell::{Cell,RefCell};

    define_class!(
        #[unsafe(super(NSView))]
        #[thread_kind = MainThreadOnly]
        #[name = "LoomPlayerInputTransparentView"]
        struct InputTransparentView;

        impl InputTransparentView {
            #[unsafe(method(hitTest:))]
            fn hit_test(&self, _point: NSPoint) -> *mut NSView { std::ptr::null_mut() }
        }
    );

    pub(super) struct Host {
        view: Retained<NSView>,
        effects: RefCell<Vec<Retained<NSVisualEffectView>>>,
        visible: Cell<usize>,
    }

    impl Host {
        pub(super) fn install(surface: &Surface, overlay: bool) -> Result<Self> {
            let thread = MainThreadMarker::new()
                .ok_or_else(|| anyhow!("Player requires the main thread."))?;
            // Surface owns this view. Called immediately after Surface::new, before playback.
            let video = unsafe { &*(surface.address as *const NSView) };
            let gpui =
                unsafe { video.superview() }.ok_or_else(|| anyhow!("Player view was detached."))?;
            let host: Retained<InputTransparentView> = unsafe {
                objc2::msg_send![InputTransparentView::alloc(thread), initWithFrame: gpui.bounds()]
            };
            host.setAutoresizingMask(Mask::ViewWidthSizable | Mask::ViewHeightSizable);
            if overlay {
                let parent = unsafe { gpui.superview() }
                    .ok_or_else(|| anyhow!("Missing player content view."))?;
                host.setFrame(gpui.frame());
                parent.addSubview_positioned_relativeTo(
                    &host,
                    NSWindowOrderingMode::Below,
                    Some(&gpui),
                );
            } else {
                gpui.addSubview(&host);
            }
            host.addSubview(video);
            Ok(Self {view:host.into_super(),effects:RefCell::default(),visible:Cell::new(0)})
        }
    }

    impl Host {
        pub(super) fn begin(&self) {self.visible.set(0);}
        pub(super) fn glass(&self,b:gpui::Bounds<gpui::Pixels>,opacity:f32) {
            let Some(thread)=MainThreadMarker::new() else {return};
            if b.is_empty() || opacity<=0. {return;}
            let i=self.visible.get();
            let mut effects=self.effects.borrow_mut();
            if i==effects.len() {
                let effect=NSVisualEffectView::initWithFrame(NSVisualEffectView::alloc(thread),NSRect::ZERO);
                effect.setBlendingMode(NSVisualEffectBlendingMode::WithinWindow);
                effect.setMaterial(NSVisualEffectMaterial::HUDWindow);
                effect.setState(NSVisualEffectState::Active);
                effect.setWantsLayer(true);
                if let Some(layer)=effect.layer() {layer.setMasksToBounds(true);}
                self.view.addSubview(&effect);
                effects.push(effect);
            }
            let effect=&effects[i];
            let w=f64::from(b.size.width);let h=f64::from(b.size.height);
            let x=f64::from(b.origin.x);let y=f64::from(b.origin.y);
            let y=if self.view.isFlipped() {y} else {self.view.bounds().size.height-y-h};
            let frame=NSRect::new(NSPoint::new(x,y),NSSize::new(w,h));
            if effect.frame()!=frame { effect.setFrame(frame); if let Some(layer)=effect.layer(){layer.setCornerRadius(w.min(h)*0.5);} }
            if effect.alphaValue()!=f64::from(opacity) {effect.setAlphaValue(f64::from(opacity));}
            if effect.isHidden() {effect.setHidden(false);}
            self.visible.set(i+1);
        }
        pub(super) fn finish_frame(&self) {
            for effect in &self.effects.borrow()[self.visible.get()..] { if !effect.isHidden(){effect.setHidden(true);} }
        }
    }

    impl Drop for Host {
        fn drop(&mut self) {
            self.view.removeFromSuperview();
        }
    }
}
