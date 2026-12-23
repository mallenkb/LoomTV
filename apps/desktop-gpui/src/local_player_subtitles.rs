use crate::ui::ScrollAxisExt as _;
use crate::{discover::PlaybackSubtitles, sidecar, text_field::TextField, theme};
use anyhow::{Context as _, Result, bail, ensure};
use gpui::{
    Context, Div, Entity, EventEmitter, Focusable, FontWeight, IntoElement, KeyDownEvent, Render,
    Stateful, Subscription, Window, div, prelude::*, px,
};
use serde::Deserialize;
use serde_json::{Value, json};
use std::{
    cell::RefCell,
    collections::{BTreeMap, HashSet},
    io::{Read, Write},
    process::Stdio,
    sync::{
        Arc,
        atomic::{AtomicBool, Ordering},
    },
    time::{Duration, Instant},
};
use tempfile::TempPath;

#[derive(Deserialize)]
struct Choice {
    name: String,
    language: String,
    #[serde(default)]
    source: String,
    #[serde(alias = "url")]
    reference: String,
}

#[derive(Deserialize)]
struct Reply {
    error: Option<String>,
    results: Option<Vec<Choice>>,
    srt: Option<String>,
}

enum SubtitleRequest {
    OpenSubtitles(Value),
    Addon(async_channel::Receiver<Result<Value>>),
}

fn request(input: Value, cancelled: &AtomicBool) -> Result<Reply> {
    let mut child = sidecar::command("subtitles.mjs")?
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .context("Could not open the subtitle helper.")?;
    let result = (|| {
        serde_json::to_writer(
            child
                .stdin
                .take()
                .context("Could not contact the subtitle helper.")?,
            &input,
        )?;
        let stdout = child
            .stdout
            .take()
            .context("Could not read the subtitle helper.")?;
        std::thread::scope(|threads| -> Result<_> {
            let read = threads.spawn(move || {
                let mut bytes = Vec::new();
                stdout.take(6 * 1024 * 1024 + 1).read_to_end(&mut bytes)?;
                Ok::<_, std::io::Error>(bytes)
            });
            let deadline = Instant::now() + Duration::from_secs(30);
            loop {
                if cancelled.load(Ordering::Acquire) || Instant::now() >= deadline {
                    let _ = child.kill();
                    bail!("Subtitle request cancelled or timed out.");
                }
                if let Some(status) = child.try_wait()? {
                    ensure!(status.success(), "The subtitle helper stopped.");
                    break;
                }
                std::thread::sleep(Duration::from_millis(75));
            }
            let bytes = read
                .join()
                .map_err(|_| anyhow::anyhow!("Could not read the subtitle result."))??;
            ensure!(
                bytes.len() <= 6 * 1024 * 1024,
                "The subtitle response was too large."
            );
            let reply: Reply = serde_json::from_slice(&bytes)?;
            if let Some(error) = reply.error {
                bail!("{error}");
            }
            Ok(reply)
        })
    })();
    if result.is_err() {
        let _ = child.kill();
    }
    let _ = child.wait();
    result
}

pub enum Action {
    Close,
    Apply(RefCell<Option<TempPath>>),
}

pub struct Panel {
    addon: Option<PlaybackSubtitles>,
    identity: Entity<TextField>,
    filter: Entity<TextField>,
    _filter_events: Subscription,
    _identity_events: Subscription,
    identity_text: String,
    choices: Vec<Choice>,
    cancel: Option<Arc<AtomicBool>>,
    expanded: HashSet<String>,
    searched: bool,
    status: String,
}

impl EventEmitter<Action> for Panel {}

impl Panel {
    pub fn new(
        key: Option<&str>,
        addon: Option<PlaybackSubtitles>,
        cx: &mut Context<Self>,
    ) -> Self {
        let identity = cx.new(|cx| TextField::new(key.unwrap_or_default(), "IMDb ID", cx));
        let filter = cx.new(|cx| TextField::new("", "Filter by language or release", cx));
        let events = cx.observe(&filter, |_, _, cx| cx.notify());
        let identity_events = cx.observe(&identity, |panel, field, cx| {
            let value = field.read(cx).value();
            if panel.identity_text != value {
                panel.identity_text = value.to_owned();
                panel.cancel();
                panel.choices.clear();
                panel.status.clear();
                panel.expanded.clear();
                panel.searched = false;
                cx.notify();
            }
        });
        Self {
            addon,
            identity,
            filter,
            _filter_events: events,
            _identity_events: identity_events,
            identity_text: key.unwrap_or_default().to_owned(),
            choices: Vec::new(),
            cancel: None,
            expanded: HashSet::new(),
            searched: false,
            status: String::new(),
        }
    }

    pub fn editing(&self, window: &Window, cx: &gpui::App) -> bool {
        [&self.identity, &self.filter]
            .iter()
            .any(|field| field.read(cx).focus_handle(cx).is_focused(window))
    }

    pub fn search(&mut self, cx: &mut Context<Self>) {
        self.fetch(None, cx);
    }

    fn fetch(&mut self, choice: Option<String>, cx: &mut Context<Self>) {
        self.cancel();
        if choice.is_none() {
            self.choices.clear();
            self.expanded.clear();
        }
        let input = if let Some(addon) = &self.addon {
            self.status = if choice.is_some() {
                "Loading subtitles…"
            } else {
                "Searching subtitle add-ons…"
            }
            .into();
            match addon.request(choice) {
                Ok(reply) => SubtitleRequest::Addon(reply),
                Err(error) => {
                    self.status = error.to_string();
                    cx.notify();
                    return;
                }
            }
        } else {
            let input = match choice {
                Some(url) => {
                    self.status = "Loading subtitles…".into();
                    json!({"url":url})
                }
                None => {
                    let key = self.identity.read(cx).value().trim();
                    if key.is_empty() || key.len() > 32 {
                        self.status = "Enter an IMDb ID before searching.".into();
                        cx.notify();
                        return;
                    }
                    self.status = "Searching OpenSubtitles v3…".into();
                    json!({"key":key})
                }
            };
            SubtitleRequest::OpenSubtitles(input)
        };
        let cancelled = Arc::new(AtomicBool::new(false));
        self.cancel = Some(cancelled.clone());
        let job_cancel = cancelled.clone();
        let work = cx.background_executor().spawn(async move {
            let reply = match input {
                SubtitleRequest::OpenSubtitles(input) => request(input, &job_cancel)?,
                SubtitleRequest::Addon(reply) => serde_json::from_value(
                    reply
                        .recv()
                        .await
                        .context("The add-on service stopped.")??,
                )
                .map_err(|_| anyhow::anyhow!("Could not read the add-on subtitles."))?,
            };
            ensure!(
                !job_cancel.load(Ordering::Acquire),
                "Subtitle request cancelled."
            );
            if let Some(data) = reply.srt {
                ensure!(
                    !data.is_empty() && data.len() <= 2 * 1024 * 1024,
                    "Invalid subtitle file."
                );
                let mut file = tempfile::Builder::new()
                    .prefix("loom-captions-")
                    .suffix(".srt")
                    .tempfile()?;
                file.write_all(data.as_bytes())?;
                Ok::<_, anyhow::Error>((Vec::new(), Some(file.into_temp_path())))
            } else {
                Ok((reply.results.context("Invalid subtitle list.")?, None))
            }
        });
        cx.spawn(async move |panel, cx| {
            let result = work.await;
            let _ = panel.update(cx, |panel, cx| {
                if cancelled.load(Ordering::Acquire) {
                    return;
                }
                panel.cancel = None;
                match result {
                    Ok((_, Some(file))) => cx.emit(Action::Apply(RefCell::new(Some(file)))),
                    Ok((found, None)) => {
                        panel.searched = true;
                        panel.status = if found.is_empty() {
                            "No subtitles found for this title.".into()
                        } else {
                            String::new()
                        };
                        panel.choices = found;
                    }
                    Err(error) => panel.status = error.to_string(),
                }
                cx.notify();
            });
        })
        .detach();
        cx.notify();
    }

    fn cancel(&mut self) {
        if let Some(cancel) = self.cancel.take() {
            cancel.store(true, Ordering::Release);
        }
    }

    fn button(
        id: impl Into<gpui::ElementId>,
        label: impl Into<gpui::SharedString>,
        cx: &mut Context<Self>,
        action: impl Fn(&mut Self, &mut Context<Self>) + 'static,
    ) -> Stateful<Div> {
        Self::activate(
            div()
                .id(id)
                .focusable()
                .tab_stop(true)
                .cursor_pointer()
                .px_3()
                .py_2()
                .rounded(px(8.))
                .bg(theme::control_veil())
                .focus(|s| s.border_1().border_color(theme::accent()))
                .hover(|s| s.bg(theme::surface_3()))
                .child(label.into()),
            cx,
            action,
        )
    }

    fn activate(
        row: Stateful<Div>,
        cx: &mut Context<Self>,
        action: impl Fn(&mut Self, &mut Context<Self>) + 'static,
    ) -> Stateful<Div> {
        row.on_click(cx.listener(move |panel, event: &gpui::ClickEvent, _, cx| {
            if event.standard_click() {
                action(panel, cx);
            }
        }))
    }
}

impl Drop for Panel {
    fn drop(&mut self) {
        self.cancel();
    }
}

impl Render for Panel {
    fn render(&mut self, _: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let addon = self.addon.is_some();
        let provider = if addon { "Add-ons" } else { "OpenSubtitles v3" };
        let busy = self.cancel.is_some();
        let filter = self.filter.read(cx).value().trim().to_lowercase();
        let mut selected_groups = BTreeMap::<&str, Vec<(usize, &Choice)>>::new();
        for (index, choice) in self.choices.iter().enumerate() {
            let search =
                format!("{} {} {}", choice.language, choice.name, choice.source).to_lowercase();
            if filter.split_whitespace().all(|word| search.contains(word)) {
                selected_groups
                    .entry(&choice.language)
                    .or_default()
                    .push((index, choice));
            }
        }
        let has_groups = !selected_groups.is_empty();
        let english = |language: &str| language == "English" || language.starts_with("English (");
        let mut groups: Vec<_> = selected_groups.into_iter().collect();
        groups.sort_by(|(left, _), (right, _)| {
            english(right)
                .cmp(&english(left))
                .then_with(|| left.cmp(right))
        });
        div().id("online-captions-panel").w_full().min_h_0()
            .flex().flex_col().flex_shrink_0().gap_3()
            .text_size(px(12.))
            .on_key_down(cx.listener(|this, event: &KeyDownEvent, window, cx| {
                match event.keystroke.key.as_str() {
                    "escape" => cx.emit(Action::Close),
                    "enter" if this.identity.read(cx).focus_handle(cx).is_focused(window)
                        && !this.identity.read(cx).is_composing() => this.search(cx),
                    _ => return,
                }
                cx.stop_propagation();
            }))
            .child(div().flex().justify_between().items_center().gap_2()
                .child(div().font_weight(FontWeight::SEMIBOLD).child("Online subtitles"))
                .child(div().text_color(theme::muted()).child(provider.to_uppercase()))
                .child(Self::button("close-captions", "Close", cx, |_, cx| cx.emit(Action::Close))))
            .child(div().rounded(px(8.)).bg(theme::control_veil()).overflow_hidden()
                .child(div().p_3().flex().flex_col().gap_2()
                    .when(!addon, |form| form.child(self.identity.clone()))
                    .child(div().flex().items_center().gap_2()
                        .child(div().flex_1().min_w_0().child(self.filter.clone()))
                        .child(if busy {
                            Self::button("cancel-caption-request", "Cancel", cx, |this, cx| {
                                this.cancel();
                                this.status.clear();
                                cx.notify();
                            })
                        } else {
                            Self::button("search-captions", if self.searched { "Refresh" } else { "Search" }, cx, |this, cx| this.search(cx))
                        }))
                    .when(!addon && !self.searched && !busy && self.identity_text.is_empty(), |box_| {
                        box_.child(div().text_color(theme::muted()).child("Enter a movie IMDb ID or an episode ID such as tt0944947:1:1."))
                    })
                    .when(!self.status.is_empty(), |box_| {
                        box_.child(div().text_color(theme::muted()).child(self.status.clone()))
                    })
                    .when(!has_groups && !self.choices.is_empty(), |box_| {
                        box_.child(div().text_color(theme::muted()).child("No subtitles match your search."))
                    }))
                .when(has_groups, |panel| {
                    panel.child(div().id("subtitle-language-list").max_h(px(320.)).overflow_y_scroll().restrict_scroll_axis()
                        .children(groups.into_iter().map(|(language, choices)| {
                            let expanded = !filter.is_empty() || self.expanded.contains(language);
                            let count = choices.len();
                            let label = language.to_owned();
                            div().border_t_1().border_color(theme::panel_border())
                                .child(Self::activate(
                                    div().id(gpui::SharedString::from(language.to_owned())).tab_index(0)
                                        .cursor_pointer().px_3().py_2().flex().justify_between().items_center()
                                        .text_size(px(11.)).text_color(theme::muted()).font_weight(FontWeight::SEMIBOLD)
                                        .hover(|style| style.bg(theme::surface_3()))
                                        .focus(|style| style.bg(theme::surface_3()))
                                        .child(format!("{} {count}", language.to_uppercase()))
                                        .child(if expanded { "⌃" } else { "⌄" }),
                                    cx, move |this, cx| {
                                        if !this.expanded.remove(&label) { this.expanded.insert(label.clone()); }
                                        cx.notify();
                                    },
                                ))
                                .when(expanded, |section| section.children(choices.into_iter().map(|(index, choice)| {
                                    let reference = choice.reference.clone();
                                    let source = if choice.source.is_empty() { provider } else { &choice.source };
                                    let row = div().id(("caption", index)).tab_index(0)
                                        .flex().items_center().gap_2().px_3().py_2()
                                        .child(div().size(px(9.)).rounded_full().bg(theme::muted()).flex_shrink_0())
                                        .child(div().min_w_0().flex().flex_col().gap_1()
                                            .child(div().truncate().child(choice.name.clone()))
                                            .child(div().truncate().text_size(px(10.)).text_color(theme::muted()).child(source.to_owned())));
                                    if busy { row.opacity(0.55) } else {
                                        Self::activate(row.cursor_pointer().hover(|style| style.bg(theme::surface_3()))
                                            .focus(|style| style.bg(theme::surface_3())), cx,
                                            move |panel, cx| panel.fetch(Some(reference.clone()), cx))
                                    }
                                })))
                        })))
                }))
    }
}

#[derive(Default)]
pub(super) struct TextTracks {
    pub(super) tracks: Vec<TextTrack>,
    pub(super) active: Option<usize>,
    last: Option<usize>,
    pub(super) delay_ms: i64,
    request: u64,
}
pub(super) struct TextTrack {
    pub(super) name: gpui::SharedString,
    cues: Vec<Cue>,
}
struct Cue {
    start: i64,
    end: i64,
    latest_end: i64,
    text: gpui::SharedString,
}
fn cue_time(input: &str) -> Option<i64> {
    let (clock, fraction) = input.split_once([',', '.'])?;
    if fraction.is_empty() || fraction.len() > 3 || !fraction.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    let mut parts = clock.rsplit(':');
    let seconds = parts.next()?.parse::<u64>().ok()?;
    let minutes = parts.next()?.parse::<u64>().ok()?;
    let hours = parts.next().unwrap_or("0").parse::<u64>().ok()?;
    if parts.next().is_some() || seconds >= 60 || minutes >= 60 || hours > 999 {
        return None;
    }
    let ms = fraction.parse::<u64>().ok()? * 10u64.pow((3 - fraction.len()) as u32);
    Some((((hours * 60 + minutes) * 60 + seconds) * 1000 + ms) as i64)
}
impl TextTrack {
    fn load(path: &std::path::Path, name: gpui::SharedString) -> Option<Self> {
        if !path.extension()?.to_str()?.eq_ignore_ascii_case("srt")
            && !path.extension()?.to_str()?.eq_ignore_ascii_case("vtt")
        {
            return None;
        }
        let mut raw = String::new();
        let file = std::fs::File::open(path).ok()?;
        if !file.metadata().ok()?.is_file() {
            return None;
        }
        file.take(2 * 1024 * 1024 + 1)
            .read_to_string(&mut raw)
            .ok()?;
        if raw.len() > 2 * 1024 * 1024 {
            return None;
        }
        let raw = raw.trim_start_matches('\u{feff}').replace("\r\n", "\n");
        let mut cues = Vec::new();
        for block in raw.split("\n\n") {
            let mut lines = block.trim().lines();
            let Some(mut timing) = lines.next() else {
                continue;
            };
            if timing.starts_with("WEBVTT") || timing.starts_with("NOTE") {
                continue;
            }
            // Keep cue markup, positioning, ASS and bitmap subtitles in the
            // native renderer if this track requires them.
            if !timing.contains("-->") {
                timing = lines.next()?;
            }
            let (start, end) = timing.split_once("-->")?;
            let start = cue_time(start.trim())?;
            let end = cue_time(end.trim())?;
            let text = lines.collect::<Vec<_>>().join("\n");
            if text.contains('<') || text.contains("{\\") || text.len() > 8192 {
                return None;
            }
            if end > start && !text.is_empty() {
                cues.push(Cue {
                    start,
                    end,
                    latest_end: 0,
                    text: text
                        .replace("&lt;", "<")
                        .replace("&gt;", ">")
                        .replace("&amp;", "&")
                        .into(),
                });
            }
        }
        if cues.is_empty() {
            return None;
        }
        cues.sort_by_key(|c| c.start);
        let mut latest = 0;
        for cue in &mut cues {
            latest = latest.max(cue.end);
            cue.latest_end = latest;
        }
        Some(Self { name, cues })
    }
}

#[derive(Clone, Copy, Default, PartialEq, serde::Deserialize, serde::Serialize)]
enum CaptionBox {
    #[default]
    Outline,
    Soft,
    Solid,
}

#[derive(Clone, Copy, serde::Deserialize, serde::Serialize)]
#[serde(default)]
pub(super) struct Appearance {
    preset: CaptionBox,
    size: u8,
    position: u8,
    opacity: u8,
    #[serde(skip)]
    more: bool,
}
impl Default for Appearance {
    fn default() -> Self {
        Self {
            preset: CaptionBox::Outline,
            size: 32,
            position: 96,
            opacity: 70,
            more: false,
        }
    }
}
impl Appearance {
    fn path() -> Option<std::path::PathBuf> {
        Some(dirs::config_dir()?.join("LoomTV GPUI/player/subtitle-appearance.json"))
    }
    pub(super) fn load() -> Self {
        let mut value: Self = Self::path()
            .and_then(|p| std::fs::File::open(p).ok())
            .and_then(|f| serde_json::from_reader(f.take(2048)).ok())
            .unwrap_or_default();
        value.size = value.size.clamp(24, 48);
        value.position = value.position.clamp(60, 100);
        value.opacity = value.opacity.clamp(30, 70);
        value
    }
    fn save(self) -> Result<()> {
        let path = Self::path().context("Could not locate subtitle preferences.")?;
        let dir = path.parent().unwrap();
        std::fs::create_dir_all(dir)?;
        let file = tempfile::NamedTempFile::new_in(dir)?;
        serde_json::to_writer(file.as_file(), &self)?;
        file.persist(path)?;
        Ok(())
    }
    fn sample(&self, text: gpui::SharedString, size: f32) -> Div {
        let outline = self.preset == CaptionBox::Outline;
        let label = |color: gpui::Hsla| {
            div()
                .text_center()
                .text_size(px(size))
                .line_height(px(size * if outline { 1.3 } else { 1.21 }))
                .font_weight(if outline {
                    FontWeight::SEMIBOLD
                } else {
                    FontWeight::BOLD
                })
                .text_color(color)
                .child(text.clone())
        };
        let mut block = div().relative().max_w_full().rounded_lg();
        if outline {
            let radius = (size / 16.).clamp(1., 3.);
            for (x, y) in [
                (-1., 0.),
                (1., 0.),
                (0., -1.),
                (0., 1.),
                (-0.7, -0.7),
                (0.7, -0.7),
                (-0.7, 0.7),
                (0.7, 0.7),
            ] {
                block = block.child(
                    div()
                        .absolute()
                        .inset_0()
                        .ml(px(radius * x))
                        .mr(px(-radius * x))
                        .mt(px(radius * y))
                        .mb(px(-radius * y))
                        .child(label(gpui::black())),
                );
            }
        } else {
            block = block
                .px(px(size * 0.28))
                .py(px(size * 0.08))
                .bg(gpui::black().opacity(if self.preset == CaptionBox::Solid {
                    1.
                } else {
                    self.opacity as f32 / 100.
                }));
        }
        block.child(label(gpui::white()).relative())
    }
}

impl super::LocalPlayer {
    pub(super) fn add_subtitle_file(
        &mut self,
        path: std::path::PathBuf,
        lease: Option<TempPath>,
        cx: &mut Context<Self>,
    ) {
        self.text_tracks.request = self.text_tracks.request.wrapping_add(1);
        let request = self.text_tracks.request;
        let generation = self.generation;
        let name = if lease.is_some() {
            "Online subtitles".to_owned()
        } else {
            path.file_name()
                .map(|n| n.to_string_lossy().into_owned())
                .unwrap_or_else(|| "Subtitle file".into())
        };
        let file = path.clone();
        let work = cx
            .background_executor()
            .spawn(async move { TextTrack::load(&file, name.into()) });
        cx.spawn(async move |this, cx| {
            let track = work.await;
            let _ = this.update(cx, |p, cx| {
                if p.generation != generation
                    || p.text_tracks.request != request
                    || p.commands.is_none()
                {
                    return;
                }
                if let Some(track) = track {
                    p.text_tracks.tracks.push(track);
                    p.select_text_track(p.text_tracks.tracks.len() - 1, cx);
                } else {
                    p.text_tracks.active = None;
                    p.send(super::Control::AddSubtitles(path, lease), cx);
                }
            });
        })
        .detach();
    }
    pub(super) fn select_text_track(&mut self, index: usize, cx: &mut Context<Self>) {
        self.text_tracks.active = Some(index);
        self.text_tracks.last = Some(index);
        self.send(super::Control::Subtitles(-1), cx);
    }
    pub(super) fn toggle_captions(&mut self, cx: &mut Context<Self>) {
        if let Some(i) = self.text_tracks.active.take() {
            self.text_tracks.last = Some(i);
            self.remembered_subtitle = None;
            cx.notify();
        } else if self.state.subtitle_id >= 0 {
            self.remembered_subtitle = Some(self.state.subtitle_id);
            self.send(super::Control::Subtitles(-1), cx);
        } else if let Some(id) = self
            .remembered_subtitle
            .filter(|id| self.state.subtitles.iter().any(|t| t.0 == *id))
        {
            self.send(super::Control::Subtitles(id), cx);
        } else if let Some(i) = self.text_tracks.last {
            self.select_text_track(i, cx);
        } else if let Some((id, _)) = self.state.subtitles.iter().find(|t| t.0 >= 0) {
            self.send(super::Control::Subtitles(*id), cx);
        } else {
            self.notice = Some("No subtitle tracks found".into());
            cx.notify();
        }
    }

    pub(super) fn subtitle_overlay(
        &self,
        window: &Window,
        overlay: bool,
        controls: bool,
    ) -> Option<Div> {
        let track = self.text_tracks.tracks.get(self.text_tracks.active?)?;
        let time = self.state.time.saturating_sub(self.text_tracks.delay_ms);
        let last = track.cues.partition_point(|c| c.start <= time);
        let first = track.cues[..last].partition_point(|c| c.latest_end <= time);
        let mut active = track.cues[first..last]
            .iter()
            .filter(|c| c.end > time)
            .peekable();
        active.peek()?;
        let h = f32::from(window.viewport_size().height);
        let bottom = h * (1. - self.subtitle_style.position as f32 / 100.)
            + if controls {
                (100. - h * 0.04).max(0.)
            } else {
                0.
            };
        Some(
            div()
                .w_full()
                .px(gpui::relative(0.05))
                .flex()
                .flex_col()
                .items_center()
                .when(overlay, |el| {
                    el.absolute().left_0().right_0().bottom(px(bottom))
                })
                .children(active.take(8).map(|c| {
                    self.subtitle_style
                        .sample(c.text.clone(), self.subtitle_style.size as f32)
                })),
        )
    }
    fn update_subtitle_style(
        &mut self,
        change: impl FnOnce(&mut Appearance),
        cx: &mut Context<Self>,
    ) {
        change(&mut self.subtitle_style);
        if let Err(error) = self.subtitle_style.save() {
            self.notice = Some(format!("Could not save subtitle appearance. {error}"));
        }
        cx.notify();
    }

    pub(super) fn appearance_controls(&self, cx: &Context<Self>) -> Div {
        use crate::theme;
        let a = self.subtitle_style;
        let mut presets = div().flex().gap_2();
        for (preset, label) in [
            (CaptionBox::Outline, "Outline"),
            (CaptionBox::Soft, "Soft box"),
            (CaptionBox::Solid, "Solid box"),
        ] {
            presets = presets.child(Self::segment(
                label,
                label,
                a.preset == preset,
                cx,
                move |p, _, cx| p.update_subtitle_style(|a| a.preset = preset, cx),
            ));
        }
        let mut sizes = div().flex().gap(px(2.));
        for (i, (value, label)) in [(24, "S"), (32, "M"), (40, "L"), (48, "XL")]
            .into_iter()
            .enumerate()
        {
            sizes = sizes.child(Self::segment(
                ("caption-size", i),
                label,
                a.size == value,
                cx,
                move |p, _, cx| p.update_subtitle_style(|a| a.size = value, cx),
            ));
        }
        let mut positions = div().flex().gap(px(2.));
        for (i, (value, label)) in [(96, "Bottom"), (92, "Raised"), (86, "High")]
            .into_iter()
            .enumerate()
        {
            positions = positions.child(Self::segment(
                ("caption-position", i),
                label,
                a.position == value,
                cx,
                move |p, _, cx| p.update_subtitle_style(|a| a.position = value, cx),
            ));
        }
        div()
            .flex()
            .flex_col()
            .gap_3()
            .text_xs()
            .child(
                div()
                    .font_weight(FontWeight::SEMIBOLD)
                    .child("Subtitle appearance"),
            )
            .child(
                div()
                    .rounded_lg()
                    .bg(theme::surface_3())
                    .p_3()
                    .flex()
                    .flex_col()
                    .gap_3()
                    .child(
                        div()
                            .h(px(92.))
                            .rounded_lg()
                            .bg(theme::surface_2())
                            .flex()
                            .items_end()
                            .justify_center()
                            .pb(px((100 - a.position) as f32 * 1.5))
                            .child(a.sample(
                                "This is how your subtitles will look.".into(),
                                14. * a.size as f32 / 32.,
                            )),
                    )
                    .child(presets)
                    .child("Size")
                    .child(sizes)
                    .child("Position")
                    .child(positions)
                    .child(Self::button(
                        "caption-more",
                        "More options",
                        cx,
                        |p, _, cx| {
                            p.subtitle_style.more = !p.subtitle_style.more;
                            cx.notify();
                        },
                    ))
                    .when(a.more, |panel| {
                        panel
                            .child(self.slider(
                                "caption-height",
                                "Height",
                                f32::from(100 - a.position),
                                0.,
                                40.,
                                1.,
                                format!("{}%", 100 - a.position),
                                cx,
                                |p, v, cx| {
                                    p.update_subtitle_style(|a| a.position = 100 - v as u8, cx)
                                },
                            ))
                            .when(a.preset == CaptionBox::Soft, |el| {
                                el.child(self.slider(
                                    "caption-opacity",
                                    "Box opacity",
                                    a.opacity as f32,
                                    30.,
                                    70.,
                                    5.,
                                    format!("{}%", a.opacity),
                                    cx,
                                    |p, v, cx| p.update_subtitle_style(|a| a.opacity = v as u8, cx),
                                ))
                            })
                            .child(Self::button(
                                "reset-caption-style",
                                "Reset appearance",
                                cx,
                                |p, _, cx| p.update_subtitle_style(|a| *a = Default::default(), cx),
                            ))
                    }),
            )
            .when(self.text_tracks.active.is_none(), |el| {
                el.child(
                    div()
                        .text_color(theme::muted())
                        .child("These settings apply to imported plain-text subtitles."),
                )
                .child(Self::button(
                    "native-caption-style",
                    format!("Native captions on next open · {}", self.captions.label()),
                    cx,
                    |p, _, cx| {
                        p.captions = p.captions.next();
                        if let Err(error) = p.captions.save() {
                            p.notice = Some(format!("Could not save caption style. {error}"));
                        }
                        cx.notify();
                    },
                ))
            })
    }
}
