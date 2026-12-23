use crate::ui::ScrollAxisExt as _;
use std::{
    collections::{BTreeSet, HashMap, HashSet},
    io::{BufRead, BufReader, Write},
    ops::Range,
    process::Stdio,
    rc::Rc,
    sync::{Arc, mpsc},
    time::{Duration, SystemTime, UNIX_EPOCH},
};

use anyhow::{Context as _, Result, bail};
use gpui::{
    Animation, AnimationExt, Context, Div, ElementId, Entity, EventEmitter, FocusHandle, Focusable,
    FontWeight, KeyDownEvent, ListAlignment, ListState, ObjectFit, Render, RenderImage,
    ScrollHandle, SharedString, Stateful, StyledImage, Window, div, img, point, prelude::*, px,
    svg,
};
use serde::Deserialize;
use serde_json::{Value, json};
use url::Url;

use crate::{posters, sidecar, text_field::TextField, theme};

const CATEGORIES: [(&str, &str); 3] = [("movie", "Movies"), ("tv", "Series"), ("anime", "Anime")];

#[derive(Deserialize)]
struct Addon {
    id: String,
    label: String,
    state: String,
    origin: String,
    catalogs: Vec<Catalog>,
}

#[derive(Clone, Deserialize)]
struct Catalog {
    id: String,
    kind: String,
    label: String,
}

#[derive(Clone, Deserialize)]
pub struct DesktopAddon {
    label: String,
    version: String,
    capabilities: Vec<String>,
    catalogs: Vec<Catalog>,
}

#[derive(Clone, Default, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct DesktopSources {
    pub addons: Vec<DesktopAddon>,
    pub live_sources: Vec<crate::live_tv::DesktopSource>,
    pub error: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Review {
    name: String,
    origin: String,
    warnings: Vec<String>,
    capabilities: Vec<String>,
    fields: Vec<Setting>,
    external_config: bool,
}

#[derive(Deserialize)]
struct Setting {
    key: String,
    label: String,
    kind: String,
    required: bool,
    options: Vec<String>,
    stored: bool,
}

#[derive(Deserialize)]
struct Item {
    id: String,
    label: String,
    year: Option<String>,
    rating: Option<f64>,
    artwork: Option<String>,
}

#[derive(Deserialize)]
struct Details {
    id: String,
    label: String,
    year: Option<String>,
    rating: Option<f64>,
    summary: Option<String>,
    genres: Vec<String>,
    videos: Vec<Item>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Stream {
    index: usize,
    label: String,
    provider: String,
    provider_label: String,
    description: Option<String>,
    resolution: String,
    playable: bool,
    external: bool,
    reason: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct PlaybackResponse {
    #[serde(flatten)]
    source: sidecar::RelaySource,
    title: String,
    subtitle_grant: Option<String>,
    subtitle_key: Option<String>,
}

#[derive(Clone)]
pub struct StreamChoice {
    pub source: sidecar::RelaySource,
    pub title: String,
    pub subtitles: Option<PlaybackSubtitles>,
    pub subtitle_key: Option<String>,
}

#[derive(Default, Deserialize)]
#[serde(default, rename_all = "camelCase")]
struct State {
    addons: Vec<Addon>,
    review: Option<Review>,
    catalog: Option<String>,
    genres: Vec<String>,
    page: usize,
    next: bool,
    results: Vec<Item>,
    item: Option<Details>,
    streams: Vec<Stream>,
    stream_title: Option<String>,
    note: String,
    playback: Option<PlaybackResponse>,
    external: Option<String>,
    persistence: String,
    tmdb_configured: bool,
}

#[derive(Deserialize)]
struct Reply {
    ok: bool,
    data: Option<Value>,
    error: Option<String>,
}

enum Request {
    Discover(Value),
    Subtitles(Value, async_channel::Sender<Result<Value>>),
    ClosePlayback(Value),
}

struct SubtitleGrant {
    sender: mpsc::Sender<Request>,
    grant: String,
}

impl Drop for SubtitleGrant {
    fn drop(&mut self) {
        let _ = self.sender.send(Request::ClosePlayback(json!({
            "action": "close-playback", "grant": self.grant
        })));
    }
}

#[derive(Clone)]
pub struct PlaybackSubtitles(Rc<SubtitleGrant>);

impl PlaybackSubtitles {
    pub fn request(
        &self,
        reference: Option<String>,
    ) -> Result<async_channel::Receiver<Result<Value>>> {
        let (reply, response) = async_channel::bounded(1);
        let request = match reference {
            Some(reference) => {
                json!({ "action": "download-subtitle", "grant": self.0.grant, "reference": reference })
            }
            None => json!({ "action": "list-subtitles", "grant": self.0.grant }),
        };
        self.0
            .sender
            .send(Request::Subtitles(request, reply))
            .map_err(|_| anyhow::anyhow!("The add-on service stopped."))?;
        Ok(response)
    }
}

pub struct Discover {
    scope: String,
    manifest: Entity<TextField>,
    search: Entity<TextField>,
    year_field: Entity<TextField>,
    genre_search: Entity<TextField>,
    _field_observers: [gpui::Subscription; 2],
    last_year: i32,
    grid: ListState,
    columns: usize,
    rank_offset: usize,
    art_queue: BTreeSet<usize>,
    art_failed: HashSet<usize>,
    art_scheduled: bool,
    catalog_error: Option<String>,
    retry_command: Option<Value>,
    hover: Option<usize>,
    menu_cursor: Option<usize>,
    credential: Entity<TextField>,
    setting_fields: HashMap<String, Entity<TextField>>,
    sender: Option<mpsc::Sender<Request>>,
    command: String,
    busy: bool,
    accept_playback: bool,
    state: State,
    desktop_addons: Vec<DesktopAddon>,
    desktop_error: Option<String>,
    status: String,
    selected_catalog: Option<Value>,
    pending_catalog: Option<Value>,
    edit_manifest: Option<String>,
    confirm_remove: Option<String>,
    show_tmdb: bool,
    show_addons: bool,
    show_search: bool,
    open_filter: Option<Filter>,
    resolution: String,
    focus: FocusHandle,
    scroll: ScrollHandle,
    artwork: HashMap<usize, Arc<RenderImage>>,
    artwork_task: Option<gpui::Task<()>>,
}

impl EventEmitter<StreamChoice> for Discover {}

#[derive(Clone, Copy, PartialEq, Eq)]
enum Filter {
    Sort,
    Genre,
    Year,
    Resolution,
    Catalog,
}

impl Filter {
    fn key(self) -> &'static str {
        match self {
            Self::Sort => "sort",
            Self::Genre => "genre",
            Self::Year => "year",
            Self::Resolution => "resolution",
            Self::Catalog => "id",
        }
    }
}

#[derive(Deserialize)]
struct Artwork {
    index: usize,
    image: String,
}

fn load_artwork(
    urls: Vec<Option<String>>,
    replies: async_channel::Sender<(usize, Arc<RenderImage>)>,
) -> Result<()> {
    let mut child = sidecar::command("discover-artwork.mjs")?
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()?;
    let result = (|| -> Result<()> {
        serde_json::to_writer(
            child.stdin.take().context("Could not load artwork.")?,
            &urls,
        )?;
        let output = child.stdout.take().context("Could not load artwork.")?;
        for line in BufReader::new(output).lines() {
            let line = line?;
            if replies.is_closed() {
                break;
            }
            if line.len() > 500_000 {
                break;
            }
            if let Ok(Artwork { index, image }) = serde_json::from_str(&line)
                && let Ok(image) = posters::server_image(&image, false)
                && replies.send_blocking((index, image)).is_err()
            {
                break;
            }
        }
        Ok(())
    })();
    let _ = child.kill();
    let _ = child.wait();
    result
}

fn worker(
    commands: mpsc::Receiver<Request>,
    replies: &async_channel::Sender<Result<State>>,
) -> Result<()> {
    let mut process = sidecar::command("discover.mjs")?
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .context("Start the add-on service")?;
    let mut input = process
        .stdin
        .take()
        .context("Connect to the add-on service")?;
    let mut output = BufReader::new(
        process
            .stdout
            .take()
            .context("Connect to the add-on service")?,
    );
    let result = (|| -> Result<()> {
        let mut line = String::new();
        for command in commands {
            if matches!(&command, Request::Subtitles(_, reply) if reply.is_closed()) {
                continue;
            }
            let body = match &command {
                Request::Discover(body)
                | Request::Subtitles(body, _)
                | Request::ClosePlayback(body) => body,
            };
            serde_json::to_writer(&mut input, body)?;
            input.write_all(b"\n")?;
            input.flush()?;
            line.clear();
            if output.read_line(&mut line)? == 0 {
                bail!("The add-on service stopped.");
            }
            let reply: Reply = serde_json::from_str(&line)
                .map_err(|_| anyhow::anyhow!("Could not read the add-on response."))?;
            let result = if reply.ok {
                reply.data.context("The add-on returned no result.")
            } else {
                Err(anyhow::anyhow!("{}", reply.error.unwrap_or_default()))
            };
            match command {
                Request::Discover(_) => {
                    let state = result.and_then(|value| {
                        serde_json::from_value(value)
                            .map_err(|_| anyhow::anyhow!("Could not read the add-on response."))
                    });
                    if replies.send_blocking(state).is_err() {
                        break;
                    }
                }
                Request::Subtitles(_, reply) => {
                    let _ = reply.send_blocking(result);
                }
                Request::ClosePlayback(_) => {}
            }
        }
        Ok(())
    })();
    let _ = process.kill();
    let _ = process.wait();
    result
}

impl Discover {
    pub fn new(scope: String, cx: &mut Context<Self>) -> Self {
        let year_field = cx.new(|cx| TextField::new("", "Search years", cx));
        let genre_search = cx.new(|cx| TextField::new("", "Search genres", cx));
        let listeners = [&year_field, &genre_search].map(|f| {
            cx.observe(f, |this, _, cx| {
                this.menu_cursor = None;
                cx.notify();
            })
        });
        let timestamp = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap_or_default()
            .as_millis() as i64;
        cx.on_release(|this, cx| {
            for (_, image) in this.artwork.drain() {
                cx.drop_image(image, None);
            }
        })
        .detach();
        Self {
            genre_search,
            _field_observers: listeners,
            last_year: crate::live_tv::local_time(timestamp).map_or(1900, |t| 1900 + t.tm_year),
            grid: ListState::new(0, ListAlignment::Top, px(220.)),
            columns: 1,
            rank_offset: 0,
            art_queue: BTreeSet::new(),
            art_failed: HashSet::new(),
            art_scheduled: false,
            catalog_error: None,
            retry_command: None,
            hover: None,
            menu_cursor: None,
            scope,
            manifest: cx.new(|cx| TextField::new("", "Add-on manifest URL", cx)),
            search: cx.new(|cx| TextField::new("", "Search titles", cx)),
            year_field,
            credential: cx
                .new(|cx| TextField::new("", "TMDB API key or read access token", cx).masked()),
            setting_fields: HashMap::new(),
            sender: None,
            command: String::new(),
            state: State::default(),
            desktop_addons: Vec::new(),
            desktop_error: None,
            status: String::new(),
            selected_catalog: None,
            pending_catalog: None,
            edit_manifest: None,
            confirm_remove: None,
            show_tmdb: false,
            show_addons: false,
            show_search: false,
            open_filter: None,
            resolution: String::new(),
            busy: false,
            accept_playback: false,
            focus: cx.focus_handle(),
            scroll: ScrollHandle::new(),
            artwork: HashMap::new(),
            artwork_task: None,
        }
    }

    pub fn activate(&mut self, cx: &mut Context<Self>) {
        if self.sender.is_none() && !self.busy {
            self.request(json!({"action":"init","scope":self.scope}), cx);
        }
    }

    pub fn desktop_sources(&mut self, sources: &DesktopSources, cx: &mut Context<Self>) {
        self.desktop_addons.clone_from(&sources.addons);
        self.desktop_error.clone_from(&sources.error);
        cx.notify();
    }

    pub fn deactivate(&mut self) {
        self.accept_playback = false;
    }

    pub fn focus(&self, window: &mut Window) {
        self.focus.focus(window);
    }

    fn request(&mut self, command: Value, cx: &mut Context<Self>) {
        if self.busy {
            return;
        }
        let kind = command["action"].as_str().unwrap_or_default();
        if self.sender.is_none() {
            if kind != "init" {
                self.activate(cx);
                return;
            }
            let (tx, rx) = mpsc::channel();
            let (replies, responses) = async_channel::unbounded();
            std::thread::spawn(move || {
                if let Err(error) = worker(rx, &replies) {
                    let _ = replies.send_blocking(Err(error));
                }
            });
            self.sender = Some(tx);
            cx.spawn(async move |this, cx| {
                while let Ok(response) = responses.recv().await {
                    if this
                        .update(cx, |this, cx| {
                            this.busy = false;
                            match response {
                                Ok(state) => this.apply(state, cx),
                                Err(error) => {
                                    this.status = error.to_string();
                                    if matches!(this.command.as_str(), "init" | "catalog" | "page")
                                    {
                                        this.catalog_error = Some(error.to_string());
                                    }
                                }
                            }
                            cx.notify();
                        })
                        .is_err()
                    {
                        return;
                    }
                }
                let _ = this.update(cx, |this, cx| {
                    this.sender = None;
                    this.busy = false;
                    cx.notify();
                });
            })
            .detach();
        }
        self.accept_playback = matches!(kind, "play" | "external");
        if matches!(kind, "init" | "catalog" | "page") {
            self.catalog_error = None;
            self.retry_command = Some(command.clone());
        }
        self.command = kind.into();
        if self
            .sender
            .as_ref()
            .is_some_and(|sender| sender.send(Request::Discover(command)).is_ok())
        {
            self.busy = true;
            self.status = "Loading…".into();
        }
        cx.notify();
    }

    fn apply(&mut self, mut state: State, cx: &mut Context<Self>) {
        self.status = state.note.clone();
        if self.command == "review" {
            self.setting_fields.clear();
            if let Some(review) = &state.review {
                for setting in &review.fields {
                    let placeholder = if setting.stored {
                        "Keep current value"
                    } else {
                        "Enter a value"
                    };
                    self.setting_fields.insert(
                        setting.key.clone(),
                        cx.new(|cx| {
                            let field = TextField::new("", placeholder, cx);
                            if setting.kind == "password" {
                                field.masked()
                            } else {
                                field
                            }
                        }),
                    );
                }
            }
            self.edit_manifest = None;
        }
        if state.review.is_none() {
            self.setting_fields.clear();
        }
        if self.command == "tmdb-settings" {
            self.show_tmdb = false;
        }
        if self.command == "catalog" {
            self.selected_catalog = self.pending_catalog.take();
        }
        if state.catalog.is_none() {
            self.selected_catalog = None;
        }
        let refreshed_catalog = matches!(self.command.as_str(), "catalog" | "page");
        if refreshed_catalog || self.command == "detail" {
            self.scroll.set_offset(point(px(0.), px(0.)));
        }
        if self.command == "streams" {
            self.resolution.clear();
        }
        if let Some(playback) = state.playback.take() {
            let subtitles = playback.subtitle_grant.and_then(|grant| {
                self.sender
                    .clone()
                    .map(|sender| PlaybackSubtitles(Rc::new(SubtitleGrant { sender, grant })))
            });
            if self.accept_playback && public_https(&playback.source.url) {
                cx.emit(StreamChoice {
                    source: playback.source,
                    title: playback.title,
                    subtitles,
                    subtitle_key: playback.subtitle_key,
                });
            }
        }
        if let Some(address) = state.external.take()
            && self.accept_playback
            && public_https(&address)
        {
            cx.open_url(&address);
        }
        if refreshed_catalog {
            if self.command == "catalog" || state.page <= 1 {
                self.rank_offset = 0;
            } else if state.page > self.state.page {
                self.rank_offset += self.state.results.len();
            } else {
                self.rank_offset = self.rank_offset.saturating_sub(state.results.len());
            }
            self.hover = None;
            self.grid.reset(0);
        }
        self.state = state;
        if refreshed_catalog || self.state.catalog.is_none() {
            self.refresh_artwork(cx);
        }
        if self.state.catalog.is_none() {
            match self.command.as_str() {
                "init" | "enable" | "reload" | "disable" | "remove" | "tmdb-settings" => {
                    self.category("movie", cx);
                }
                _ => {}
            }
        } else if self.command == "detail"
            && self
                .state
                .item
                .as_ref()
                .is_some_and(|item| item.videos.is_empty())
        {
            self.request(json!({"action":"streams"}), cx);
        }
    }

    fn refresh_artwork(&mut self, cx: &mut Context<Self>) {
        self.artwork_task = None;
        for image in self.artwork.drain().map(|(_, image)| image) {
            cx.drop_image(image, None);
        }
        self.art_queue.clear();
        self.art_failed.clear();
        self.art_scheduled = false;
    }

    fn want_artwork(&mut self, range: Range<usize>, cx: &mut Context<Self>) {
        for index in range {
            if !self.artwork.contains_key(&index)
                && !self.art_failed.contains(&index)
                && self
                    .state
                    .results
                    .get(index)
                    .is_some_and(|item| item.artwork.is_some())
            {
                self.art_queue.insert(index);
            }
        }
        if !self.art_scheduled && self.artwork_task.is_none() && !self.art_queue.is_empty() {
            self.art_scheduled = true;
            let view = cx.weak_entity();
            cx.defer(move |cx| {
                let _ = view.update(cx, |this, cx| {
                    this.art_scheduled = false;
                    this.start_artwork(cx);
                });
            });
        }
    }

    fn start_artwork(&mut self, cx: &mut Context<Self>) {
        if self.artwork_task.is_some() || self.art_queue.is_empty() {
            return;
        }
        let top = self.grid.logical_scroll_top().item_ix.saturating_sub(1) * self.columns;
        let limit = self.columns * 8;
        self.art_queue
            .retain(|&idx| idx >= top.saturating_sub(self.columns * 2) && idx < top + limit);
        let mut indices: Vec<_> = self.art_queue.iter().copied().collect();
        indices.sort_by_key(|&i| i.abs_diff(top));
        indices.truncate(12);
        if indices.is_empty() {
            return;
        }
        for &i in &indices {
            self.art_failed.insert(i);
            self.art_queue.remove(&i);
        }
        let urls = indices
            .iter()
            .map(|&i| self.state.results[i].artwork.clone())
            .collect();
        let (tx, rx) = async_channel::bounded(3);
        std::thread::spawn(move || {
            let _ = load_artwork(urls, tx);
        });
        self.artwork_task = Some(cx.spawn(async move |this, cx| {
            while let Ok((batch_index, image)) = rx.recv().await {
                let Some(&i) = indices.get(batch_index) else {
                    continue;
                };
                if this
                    .update(cx, |this, cx| {
                        this.artwork.insert(i, image);
                        this.art_failed.remove(&i);
                        let top =
                            this.grid.logical_scroll_top().item_ix.saturating_sub(1) * this.columns;
                        if this.artwork.len() > limit.max(24)
                            && let Some(old) = this
                                .artwork
                                .keys()
                                .copied()
                                .max_by_key(|&j| j.abs_diff(top + this.columns * 2))
                            && let Some(image) = this.artwork.remove(&old)
                        {
                            cx.drop_image(image, None);
                        }
                        cx.notify();
                    })
                    .is_err()
                {
                    return;
                }
            }
            let _ = this.update(cx, |this, cx| {
                this.artwork_task = None;
                this.start_artwork(cx);
            });
        }));
    }

    fn category(&mut self, category: &str, cx: &mut Context<Self>) {
        if self.busy {
            return;
        }
        let provider = match category {
            "anime" => "anilist",
            _ if self.state.tmdb_configured => "tmdb",
            _ => "cinemeta",
        };
        self.show_addons = false;
        self.open_filter = None;
        self.dispatch(
            json!({"action":"catalog","builtin":true,"kind":category,"provider":provider}),
            cx,
        );
    }

    fn dispatch(&mut self, mut command: Value, cx: &mut Context<Self>) {
        if self.busy {
            return;
        }
        match command["action"].as_str() {
            Some("catalog") => {
                if command["readQuery"] == true {
                    command["query"] = self.search.read(cx).value().trim().into();
                }
                if let Some(fields) = command.as_object_mut() {
                    fields.remove("readQuery");
                }
                self.show_search = false;
                self.show_addons = false;
                self.open_filter = None;
                self.pending_catalog = Some(command.clone());
                self.show_tmdb = false;
            }
            Some("review") => {
                self.show_tmdb = false;
                if command["typed"] == true {
                    command["url"] = self.manifest.read(cx).value().trim().into();
                    if let Some(provider) = &self.edit_manifest {
                        command["provider"] = provider.clone().into();
                    }
                    self.manifest
                        .update(cx, |field, cx| field.set_value("", cx));
                }
            }
            Some("enable") => {
                command["values"] = Value::Object(
                    self.setting_fields
                        .iter()
                        .map(|(key, field)| (key.clone(), Value::from(field.read(cx).value())))
                        .collect(),
                );
            }
            Some("tmdb-settings") if command["clear"] != true => {
                if self.credential.read(cx).value().trim().is_empty() {
                    self.status = "Enter your TMDB credential.".into();
                    cx.notify();
                    return;
                }
                command["credential"] = self.credential.read(cx).value().trim().into();
                self.credential
                    .update(cx, |field, cx| field.set_value("", cx));
            }
            Some("detail" | "streams" | "close-streams" | "back") => {
                self.open_filter = None;
            }
            _ => {}
        }
        self.confirm_remove = None;
        self.request(command, cx);
    }

    fn action(
        &self,
        id: impl Into<ElementId>,
        label: impl Into<SharedString>,
        cmd: Value,
        cx: &mut Context<Self>,
    ) -> Stateful<Div> {
        activate(
            control(id, label).when(self.busy, |this| this.opacity(0.55)),
            cx,
            move |this, _, cx| this.dispatch(cmd.clone(), cx),
        )
    }

    fn source(&self, addon: &Addon, index: usize, cx: &mut Context<Self>) -> Div {
        let provider = addon.id.clone();
        let remove = provider.clone();
        let confirming = self.confirm_remove.as_ref() == Some(&provider);
        let enabled = addon.state == "enabled";
        div().flex().flex_col().gap_1().border_t_1().border_color(theme::border()).pt_3().mt_2()
            .child(div().truncate().font_weight(FontWeight::SEMIBOLD).child(addon.label.clone()))
            .child(div().truncate().text_size(px(12.)).text_color(theme::muted()).child(addon.origin.clone()))
            .child(div().text_size(px(12.)).text_color(theme::muted()).child(if enabled { "Enabled" } else { "Disabled" }))
            .children(addon.catalogs.iter().enumerate().map(|(catalog_index, catalog)| {
                self.action(SharedString::from(format!("catalog-{index}-{catalog_index}")), format!("{} · {}", catalog.label, catalog.kind),
                    json!({"action":"catalog","id":catalog.id,"kind":catalog.kind,"provider":addon.id}), cx)
            }))
            .child(div().flex().gap_1().flex_wrap()
                .child(self.action(("review-addon", index), if enabled { "Review update" } else { "Review & enable" }, json!({"action":"review","provider":provider}), cx))
                .child(control(("edit-url", index), "Edit URL").on_click(cx.listener(move |this, _, _, cx| {
                    if !this.busy {
                        this.edit_manifest = Some(provider.clone());
                        this.manifest.update(cx, |field, cx| field.set_value("", cx));
                        cx.notify();
                    }
                })))
                .when(enabled, |this| this.child(self.action(("disable",index), "Disable", json!({"action":"disable","provider":addon.id}), cx)))
                .child(if confirming {
                    self.action(("confirm-remove", index), "Confirm removal", json!({"action":"remove","provider":remove}), cx)
                } else {
                    control(("remove", index), "Remove").on_click(cx.listener(move |this, _, _, cx| {
                        if !this.busy { this.confirm_remove = Some(remove.clone()); cx.notify(); }
                    }))
                })
                .when(confirming, |this| this.child(control(("cancel-remove", index), "Cancel").on_click(cx.listener(|this, _, _, cx| {
                    this.confirm_remove = None;
                    cx.notify();
                })))),
            )
    }

    fn sidebar(&self, cx: &mut Context<Self>) -> Div {
        let editing_name = self
            .edit_manifest
            .as_ref()
            .and_then(|id| self.state.addons.iter().find(|addon| &addon.id == id))
            .map(|addon| addon.label.clone());
        div()
            .w_full()
            .flex_shrink_0()
            .p_4()
            .flex()
            .flex_col()
            .gap_2()
            .child(
                div()
                    .text_xl()
                    .font_weight(FontWeight::BOLD)
                    .child("Add-ons"),
            )
            .child(div().text_size(px(12.)).text_color(theme::muted()).child(
                match self.state.persistence.as_str() {
                    "saved" => "Add-ons are saved to this profile.",
                    "session" => "Secure storage unavailable. Add-ons stay in this session.",
                    _ => "Loading add-ons…",
                },
            ))
            .child(self.action(
                "archive",
                "Internet Archive",
                json!({"action":"catalog","builtin":true,"provider":"archive"}),
                cx,
            ))
            .child(control("tmdb-setup", "TMDB settings").on_click(cx.listener(
                |this, _, _, cx| {
                    if !this.busy {
                        this.show_tmdb = true;
                        this.credential
                            .update(cx, |field, cx| field.set_value("", cx));
                        cx.notify();
                    }
                },
            )))
            .when_some(editing_name, |this, label| {
                this.child(format!("Update {label}"))
            })
            .child(self.manifest.clone())
            .child(self.action(
                "review",
                "Review add-on",
                json!({"action":"review","typed":true}),
                cx,
            ))
            .when(self.edit_manifest.is_some(), |this| {
                this.child(
                    control("cancel-url", "Cancel URL edit").on_click(cx.listener(
                        |this, _, _, cx| {
                            this.edit_manifest = None;
                            this.manifest
                                .update(cx, |field, cx| field.set_value("", cx));
                            cx.notify();
                        },
                    )),
                )
            })
            .child(self.action(
                "cinemeta",
                "Review Cinemeta",
                json!({"action":"review","builtin":"cinemeta"}),
                cx,
            ))
            .child(self.action(
                "archive-addon",
                "Review Internet Archive add-on",
                json!({"action":"review","builtin":"archive"}),
                cx,
            ))
            .child(self.action(
                "opensubtitles-addon",
                "Review OpenSubtitles v3",
                json!({"action":"review","builtin":"opensubtitles"}),
                cx,
            ))
            .when(self.state.persistence == "saved", |this| {
                this.child(self.action(
                    "reload",
                    "Reload saved add-ons",
                    json!({"action":"reload"}),
                    cx,
                ))
            })
            .children(
                self.state
                    .addons
                    .iter()
                    .enumerate()
                    .map(|(index, addon)| self.source(addon, index, cx)),
            )
            .when(
                !self.desktop_addons.is_empty() || self.desktop_error.is_some(),
                |panel| panel.child(self.saved_desktop_addons()),
            )
    }

    fn saved_desktop_addons(&self) -> Div {
        div()
            .mt_3()
            .pt_3()
            .border_t_1()
            .border_color(theme::border())
            .flex()
            .flex_col()
            .gap_2()
            .child(
                div()
                    .font_weight(FontWeight::SEMIBOLD)
                    .child("Saved in Electron"),
            )
            .when_some(self.desktop_error.as_ref(), |panel, error| {
                panel.child(
                    div()
                        .text_size(px(12.))
                        .text_color(theme::muted())
                        .child(error.clone()),
                )
            })
            .when(!self.desktop_addons.is_empty(), |panel| {
                panel.child(
                    div()
                        .text_size(px(12.))
                        .text_color(theme::muted())
                        .child("Browse and play from these add-ons in Electron."),
                )
            })
            .children(self.desktop_addons.iter().map(|addon| {
                div()
                    .p_3()
                    .rounded(px(8.))
                    .border_1()
                    .border_color(theme::border())
                    .flex()
                    .flex_col()
                    .gap_1()
                    .child(
                        div()
                            .flex()
                            .items_center()
                            .justify_between()
                            .gap_2()
                            .child(
                                div()
                                    .min_w_0()
                                    .truncate()
                                    .font_weight(FontWeight::SEMIBOLD)
                                    .child(addon.label.clone()),
                            )
                            .child(
                                div()
                                    .text_size(px(12.))
                                    .text_color(theme::muted())
                                    .child(addon.version.clone()),
                            ),
                    )
                    .when(!addon.capabilities.is_empty(), |row| {
                        row.child(
                            div()
                                .truncate()
                                .text_size(px(12.))
                                .text_color(theme::muted())
                                .child(addon.capabilities.join(" · ")),
                        )
                    })
                    .children(addon.catalogs.iter().map(|catalog| {
                        div()
                            .truncate()
                            .text_size(px(12.))
                            .text_color(theme::muted())
                            .child(format!("{} · {}", catalog.label, catalog.kind))
                    }))
            }))
    }

    fn review(&self, review: &Review, cx: &mut Context<Self>) -> Stateful<Div> {
        let capabilities = review.capabilities.join(", ");
        div().id("addon-review").overflow_y_scroll().restrict_scroll_axis().flex_1().flex().flex_col().gap_3()
            .child(div().text_xl().font_weight(FontWeight::BOLD).child(review.name.clone()))
            .child(div().text_color(theme::muted()).child(review.origin.clone()))
            .when(!capabilities.is_empty(), |this| this.child(format!("Requested access · {capabilities}")))
            .children(review.warnings.iter().filter(|warning| !warning.contains("Torrent sources")).cloned())
            .when(review.external_config, |this| this.child("Complete this add-on's setup on its website, then paste the configured manifest URL."))
            .children(review.fields.iter().enumerate().filter_map(|(index, setting)| {
                let field = self.setting_fields.get(&setting.key)?.clone();
                let options: Vec<String> = if !setting.options.is_empty() { setting.options.clone() } else if matches!(setting.kind.as_str(), "boolean" | "checkbox") {
                    vec!["true".into(), "false".into()]
                } else { Vec::new() };
                Some(div().max_w(px(520.)).child(format!("{}{}", setting.label, if setting.required { " (required)" } else { "" }))
                    .child(field.clone())
                    .when(!options.is_empty(), |this| this.child(div().flex().flex_wrap().gap_1().mt_1().children(options.into_iter().enumerate().map(|(choice, option)| {
                        let field = field.clone();
                        control(SharedString::from(format!("option-{index}-{choice}")), option.clone()).on_click(cx.listener(move |_, _, _, cx| {
                            field.update(cx, |field, cx| field.set_value(&option, cx));
                        }))
                    })))))
            }))
            .child(div().flex().gap_2()
                .when(!review.external_config, |this| this.child(self.action("enable", if self.state.persistence == "saved" { "Approve and enable" } else { "Enable for this session" }, json!({"action":"enable"}), cx)))
                .child(self.action("cancel", "Cancel", json!({"action":"cancel"}), cx)))
    }

    fn browse_command(&self) -> Value {
        self.selected_catalog.clone().unwrap_or_else(|| {
            let provider = if self.state.tmdb_configured {
                "tmdb"
            } else {
                "cinemeta"
            };
            json!({"action":"catalog","builtin":true,"kind":"movie","provider":provider})
        })
    }

    fn search(&mut self, cx: &mut Context<Self>) {
        let mut command = self.browse_command();
        command["readQuery"] = true.into();
        self.dispatch(command, cx);
    }

    fn set_filter(&mut self, filter: Filter, value: &str, cx: &mut Context<Self>) {
        self.open_filter = None;
        if filter == Filter::Catalog {
            let mut cmd = self.browse_command();
            cmd["id"] = value.into();
            cmd["genre"] = "".into();
            cmd["year"] = "".into();
            self.dispatch(cmd, cx);
            return;
        }
        if filter == Filter::Resolution {
            self.resolution = value.to_owned();
            cx.notify();
            return;
        }
        let mut command = self.browse_command();
        command[filter.key()] = value.into();
        self.dispatch(command, cx);
    }

    fn filter_value(&self, filter: Filter) -> &str {
        if filter == Filter::Resolution {
            return &self.resolution;
        }
        self.selected_catalog
            .as_ref()
            .and_then(|command| command[filter.key()].as_str())
            .unwrap_or("")
    }

    fn options(&self, filter: Filter) -> Vec<(String, String)> {
        match filter {
            Filter::Genre => std::iter::once((String::new(), "All genres".to_owned()))
                .chain(
                    self.state
                        .genres
                        .iter()
                        .map(|genre| (genre.clone(), genre.clone())),
                )
                .collect(),
            Filter::Sort => {
                let cinemeta = self.browse_command()["provider"] == "cinemeta";
                let entries = if cinemeta {
                    [
                        ("trending", "Popular"),
                        ("featured", "Featured"),
                        ("latest", "New"),
                    ]
                    .as_slice()
                } else {
                    [
                        ("trending", "Trending"),
                        ("popular", "Popular"),
                        ("featured", "Top Rated"),
                        ("latest", "Latest"),
                    ]
                    .as_slice()
                };
                entries
                    .iter()
                    .map(|(value, label)| (value.to_string(), label.to_string()))
                    .collect()
            }
            Filter::Resolution => [
                ("", "All resolutions"),
                ("4320", "8K / 4320p"),
                ("2160", "4K / 2160p"),
                ("1440", "1440p"),
                ("1080", "1080p"),
                ("720", "720p"),
                ("480", "480p"),
                ("360", "360p"),
                ("sd", "SD"),
                ("unknown", "Unspecified"),
            ]
            .into_iter()
            .map(|(value, label)| (value.to_owned(), label.to_owned()))
            .collect(),
            Filter::Year => std::iter::once((String::new(), "All years".to_owned()))
                .chain(
                    (1900..=self.last_year)
                        .rev()
                        .map(|y| (y.to_string(), y.to_string())),
                )
                .collect(),
            Filter::Catalog => {
                let cmd = self.browse_command();
                self.state
                    .addons
                    .iter()
                    .find(|a| cmd["provider"] == a.id)
                    .into_iter()
                    .flat_map(|a| a.catalogs.iter())
                    .filter(|c| cmd["kind"] == c.kind)
                    .map(|c| (c.id.clone(), c.label.clone()))
                    .collect()
            }
        }
    }

    fn menu_options(&self, filter: Filter, cx: &Context<Self>) -> Vec<(String, String)> {
        let text = match filter {
            Filter::Year => self.year_field.read(cx).value(),
            Filter::Genre => self.genre_search.read(cx).value(),
            _ => "",
        };
        let query = text.trim().to_lowercase();
        self.options(filter)
            .into_iter()
            .filter(|(_, label)| query.is_empty() || label.to_lowercase().contains(&query))
            .collect()
    }

    fn filter_control(&self, filter: Filter, fallback: &str, cx: &mut Context<Self>) -> Div {
        let current = self.filter_value(filter);
        let shown = match filter {
            Filter::Sort => self
                .options(filter)
                .into_iter()
                .find(|(key, _)| {
                    key == if current.is_empty() {
                        "trending"
                    } else {
                        current
                    }
                })
                .map(|(_, s)| s),
            Filter::Catalog | Filter::Resolution => self
                .options(filter)
                .into_iter()
                .find(|(key, _)| key == current)
                .map(|(_, s)| s),
            _ => (!current.is_empty()).then(|| current.to_owned()),
        }
        .unwrap_or_else(|| fallback.to_owned());
        let open = self.open_filter == Some(filter);
        let button = control(filter.key(), "")
            .w_full()
            .h_8()
            .rounded_full()
            .justify_between()
            .text_sm()
            .bg(theme::surface_2())
            .child(div().flex_1().min_w_0().truncate().child(shown))
            .child(
                div()
                    .ml_2()
                    .text_color(theme::muted())
                    .child(if open { "⌃" } else { "⌄" }),
            );
        div()
            .relative()
            .w(px(160.))
            .child(activate(button, cx, move |this, window, cx| {
                this.open_filter = (!open).then_some(filter);
                this.menu_cursor = None;
                if !open && matches!(filter, Filter::Genre | Filter::Year) {
                    let field = if filter == Filter::Genre {
                        &this.genre_search
                    } else {
                        &this.year_field
                    };
                    field.update(cx, |f, cx| f.set_value("", cx));
                    field.read(cx).focus_handle(cx).focus(window);
                }
                cx.notify();
            }))
            .when(open, |wrapper| {
                wrapper.child(gpui::deferred(self.filter_menu(filter, cx)))
            })
    }

    fn filter_menu(&self, filter: Filter, cx: &mut Context<Self>) -> Stateful<Div> {
        let values = self.menu_options(filter, cx);
        let current = self.filter_value(filter);
        let mut list = div()
            .id("discover-options")
            .max_h(px(if matches!(filter, Filter::Year | Filter::Genre) {
                208.
            } else {
                256.
            }))
            .overflow_y_scroll().restrict_scroll_axis();
        if values.is_empty() {
            list = list.child(
                div()
                    .px_3()
                    .py_2()
                    .text_sm()
                    .text_color(theme::muted())
                    .child("No matching options"),
            );
        }
        for (i, (key, label)) in values.into_iter().enumerate() {
            let selected =
                key == current || filter == Filter::Sort && current.is_empty() && key == "trending";
            list = list.child(activate(
                control(("filter-option", i), label)
                    .border_0()
                    .rounded_md()
                    .w_full()
                    .bg(if selected || self.menu_cursor == Some(i) {
                        theme::active_bg()
                    } else {
                        theme::surface_2()
                    })
                    .when(selected, |v| {
                        v.child(div().ml_auto().text_color(theme::accent()).child("✓"))
                    }),
                cx,
                move |this, _, cx| this.set_filter(filter, &key, cx),
            ));
        }
        div()
            .id("discover-filter-menu")
            .occlude()
            .absolute()
            .top(px(36.))
            .left_0()
            .w(px(200.))
            .p_1()
            .rounded_lg()
            .shadow_lg()
            .border_1()
            .border_color(theme::border())
            .bg(theme::surface_2())
            .on_mouse_down_out(cx.listener(|this, _, _, cx| {
                this.open_filter = None;
                cx.notify();
            }))
            .when(matches!(filter, Filter::Year | Filter::Genre), |v| {
                v.child(div().p_1().pb_2().child(if filter == Filter::Year {
                    self.year_field.clone()
                } else {
                    self.genre_search.clone()
                }))
            })
            .child(list)
    }

    fn menu_key(&mut self, filter: Filter, key: &str, cx: &mut Context<Self>) {
        let values = self.menu_options(filter, cx);
        if values.is_empty() {
            return;
        }
        match key {
            "up" => {
                self.menu_cursor = Some(
                    self.menu_cursor
                        .map_or(values.len() - 1, |i| i.saturating_sub(1)),
                )
            }
            "down" => {
                self.menu_cursor = Some(
                    self.menu_cursor
                        .map_or(0, |i| (i + 1).min(values.len() - 1)),
                )
            }
            "enter" => {
                if let Some(i) = self
                    .menu_cursor
                    .or_else(|| (values.len() == 1).then_some(0))
                {
                    self.set_filter(filter, &values[i].0, cx);
                }
            }
            _ => return,
        }
        cx.notify();
    }

    fn header(&self, cx: &mut Context<Self>) -> Div {
        let current = self
            .pending_catalog
            .as_ref()
            .filter(|_| self.busy && self.command == "catalog")
            .or(self.selected_catalog.as_ref());
        div()
            .relative()
            .flex()
            .justify_center()
            .items_center()
            .h(px(96.))
            .flex_shrink_0()
            .child(
                div()
                    .flex()
                    .items_center()
                    .gap_3()
                    .child(
                        div()
                            .flex()
                            .items_center()
                            .h(px(48.))
                            .p_1()
                            .rounded_full()
                            .border_1()
                            .border_color(theme::border())
                            .bg(theme::surface())
                            .children(CATEGORIES.map(|(kind, label)| {
                                let selected = current.map_or(kind == "movie", |command| {
                                    command["builtin"] == true && command["kind"] == kind
                                });
                                activate(
                                    div()
                                        .id(kind)
                                        .tab_index(0)
                                        .h_full()
                                        .px_5()
                                        .flex()
                                        .items_center()
                                        .rounded_full()
                                        .cursor_pointer()
                                        .text_size(px(12.))
                                        .font_weight(FontWeight::SEMIBOLD)
                                        .when(selected, |p| {
                                            p.bg(theme::text())
                                                .text_color(theme::accent_foreground())
                                        })
                                        .when(!selected, |p| {
                                            p.text_color(theme::muted())
                                                .hover(|s| s.text_color(theme::text()))
                                        })
                                        .focus(|s| s.border_1().border_color(theme::accent()))
                                        .child(label),
                                    cx,
                                    move |this, _, cx| this.category(kind, cx),
                                )
                            })),
                    )
                    .child(activate(
                        control("discover-search", "")
                            .w(px(48.))
                            .h(px(48.))
                            .p_0()
                            .justify_center()
                            .rounded_full()
                            .child(
                                svg()
                                    .path("search")
                                    .size(px(16.))
                                    .text_color(theme::muted()),
                            ),
                        cx,
                        |this, window, cx| {
                            this.show_search = !this.show_search;
                            this.open_filter = None;
                            if this.show_search {
                                let command = this.browse_command();
                                let query = command["query"].as_str().unwrap_or_default();
                                this.search
                                    .update(cx, |field, cx| field.set_value(query, cx));
                                this.search.read(cx).focus_handle(cx).focus(window);
                            }
                            cx.notify();
                        },
                    )),
            )
            .child(activate(
                control("show-addons", "Add-ons")
                    .absolute()
                    .right(px(24.))
                    .rounded_full(),
                cx,
                |this, _, cx| {
                    this.show_addons = true;
                    this.open_filter = None;
                    cx.notify();
                },
            ))
    }

    fn filters(&self, cx: &mut Context<Self>) -> Div {
        let command = self.browse_command();
        if command["builtin"] != true {
            let addon = self
                .state
                .addons
                .iter()
                .find(|a| command["provider"] == a.id);
            let types: Vec<_> = addon
                .into_iter()
                .flat_map(|a| &a.catalogs)
                .map(|c| c.kind.as_str())
                .collect::<BTreeSet<_>>()
                .into_iter()
                .collect();
            let mut controls = div().flex().flex_wrap().items_center().gap_2();
            for (i, kind) in types.into_iter().enumerate() {
                if let Some(c) = addon.and_then(|a| a.catalogs.iter().find(|c| c.kind == kind)) {
                    let label = match kind {
                        "movie" => "Movies",
                        "series" | "tv" => "Series",
                        "anime" => "Anime",
                        _ => kind,
                    };
                    let next = json!({"action":"catalog","provider":command["provider"],"id":c.id,"kind":kind});
                    controls = controls.child(
                        self.action(("addon-type", i), label.to_owned(), next, cx)
                            .rounded_full()
                            .h_8()
                            .when(command["kind"] == kind, |v| {
                                v.bg(theme::accent()).text_color(theme::accent_foreground())
                            }),
                    );
                }
            }
            return div()
                .pb_5()
                .flex()
                .flex_col()
                .gap_4()
                .child(
                    div().text_xl().font_weight(FontWeight::SEMIBOLD).child(
                        addon
                            .map(|a| a.label.clone())
                            .unwrap_or_else(|| "Add-on".into()),
                    ),
                )
                .child(
                    div()
                        .text_sm()
                        .text_color(theme::muted())
                        .child("Browse this source's titles."),
                )
                .child(
                    controls
                        .child(self.filter_control(Filter::Catalog, "Catalog", cx))
                        .child(self.filter_control(Filter::Genre, "All genres", cx))
                        .child(self.filter_control(Filter::Year, "All years", cx))
                        .child(
                            self.action("refresh-catalog", "Refresh", command, cx)
                                .h_8()
                                .rounded_full(),
                        ),
                );
        }
        let query = command["query"].as_str().unwrap_or_default();
        let sort = self.filter_value(Filter::Sort);
        let active_sort = !matches!(sort, "" | "trending");
        let active_genre = self.filter_value(Filter::Genre);
        let active_year = self.filter_value(Filter::Year);
        let active = active_sort || !active_genre.is_empty() || !active_year.is_empty();
        let sort_label = self
            .options(Filter::Sort)
            .into_iter()
            .find(|(key, _)| key == sort)
            .map(|(_, label)| label);
        div()
            .flex()
            .flex_col()
            .gap_3()
            .when(!query.is_empty(), |column| {
                let mut clear = command.clone();
                clear["query"] = "".into();
                clear["readQuery"] = false.into();
                column.child(
                    div().flex().child(
                        self.action(
                            "clear-discover-search",
                            format!("Clear search: {query}"),
                            clear,
                            cx,
                        )
                        .rounded_full()
                        .h(px(30.)),
                    ),
                )
            })
            .child(
                div()
                    .flex()
                    .items_center()
                    .flex_wrap()
                    .gap_3()
                    .child(self.filter_control(Filter::Sort, "Sort by", cx))
                    .child(self.filter_control(Filter::Genre, "All genres", cx))
                    .child(self.filter_control(Filter::Year, "All years", cx))
                    .when(active, |row| {
                        let mut reset = command.clone();
                        reset["sort"] = "trending".into();
                        reset["genre"] = "".into();
                        reset["year"] = "".into();
                        reset["readQuery"] = false.into();
                        row.child(
                            self.action("reset-discover-filters", "Reset filters", reset, cx)
                                .text_xs()
                                .border_0()
                                .bg(theme::bg())
                                .text_color(theme::muted()),
                        )
                    }),
            )
            .when(active, |column| {
                column.child(
                    div().flex().flex_wrap().gap_2().children(
                        sort_label
                            .as_deref()
                            .filter(|_| active_sort)
                            .into_iter()
                            .chain([active_genre, active_year])
                            .filter(|label| !label.is_empty())
                            .map(|label| {
                                div()
                                    .rounded_full()
                                    .border_1()
                                    .border_color(theme::border())
                                    .px_3()
                                    .py_1()
                                    .text_size(px(12.))
                                    .text_color(theme::muted())
                                    .child(label.to_owned())
                            }),
                    ),
                )
            })
    }

    fn poster(
        &self,
        item: &Item,
        index: usize,
        width: f32,
        cx: &mut Context<Self>,
    ) -> Stateful<Div> {
        let key = item.id.clone();
        let hovered = self.hover == Some(index);
        let image = poster_image(&item.label, item.rating, self.artwork.get(&index), width);
        let play = div()
            .absolute()
            .inset_0()
            .flex()
            .items_center()
            .justify_center()
            .bg(gpui::black().opacity(0.35))
            .rounded_lg()
            .child(
                div()
                    .flex()
                    .items_center()
                    .gap(px(6.))
                    .px(px(14.))
                    .h_9()
                    .rounded_full()
                    .bg(theme::text())
                    .text_color(theme::accent_foreground())
                    .font_weight(FontWeight::SEMIBOLD)
                    .child(svg().path("play").size_4())
                    .child("Play"),
            );
        let poster = div()
            .relative()
            .w_full()
            .h(px(width * 1.5))
            .child(image)
            .child(
                div()
                    .absolute()
                    .left_3()
                    .top_1()
                    .text_size(px(43.2))
                    .line_height(px(44.))
                    .font_weight(FontWeight::BLACK)
                    .text_color(theme::text())
                    .child((index + 1 + self.rank_offset).to_string()),
            )
            .child(if hovered {
                play.with_animation(
                    ("poster-hover", index),
                    Animation::new(Duration::from_millis(200)).with_easing(gpui::ease_in_out),
                    |v, t| v.opacity(t),
                )
                .into_any_element()
            } else {
                play.opacity(0.).into_any_element()
            });
        activate(
            div()
                .id(("discover-poster", index))
                .group("discover-poster")
                .tab_index(0)
                .w(px(width))
                .flex_shrink_0()
                .min_w_0()
                .rounded_lg()
                .cursor_pointer()
                .on_hover(cx.listener(move |this, in_bounds, _, cx| {
                    if *in_bounds {
                        this.hover = Some(index);
                    } else if this.hover == Some(index) {
                        this.hover = None;
                    }
                    cx.notify();
                }))
                .focus(|s| s.bg(theme::active_bg()))
                .active(|s| s.opacity(0.85))
                .child(poster)
                .child(
                    div()
                        .mt_2()
                        .truncate()
                        .text_sm()
                        .font_weight(FontWeight::SEMIBOLD)
                        .child(item.label.clone()),
                )
                .when_some(item.year.as_ref(), |v, year| {
                    v.child(
                        div()
                            .mt(px(6.))
                            .truncate()
                            .text_xs()
                            .text_color(theme::muted())
                            .child(year.clone()),
                    )
                }),
            cx,
            move |this, _, cx| this.dispatch(json!({"action":"detail","id":key}), cx),
        )
    }

    fn catalog(&mut self, available: f32, cx: &mut Context<Self>) -> Div {
        let compact = available < 640.;
        let gap = if compact { 14. } else { 24. };
        let min = if compact { 104. } else { 176. };
        let columns = ((available + gap) / (min + gap)).floor().max(1.) as usize;
        let width = ((available - (columns - 1) as f32 * gap) / columns as f32).min(if compact {
            150.
        } else {
            200.
        });
        let loading = self.busy && matches!(self.command.as_str(), "catalog" | "page" | "init");
        let failed = self.catalog_error.is_some();
        let count = if loading {
            18
        } else if failed {
            0
        } else {
            self.state.results.len()
        };
        let rows = count.div_ceil(columns);
        if self.grid.item_count() != rows + 2 || self.columns != columns {
            self.columns = columns;
            self.grid.reset(rows + 2);
        }
        let weak = cx.entity().downgrade();
        div().flex_1().min_h_0().child(
            gpui::list(self.grid.clone(), move |row, _, cx| {
                weak.update(cx, |this, cx| {
                    if row == 0 {
                        return div()
                            .when(this.show_search, |v| {
                                v.child(
                                    div()
                                        .mb_4()
                                        .flex()
                                        .gap_2()
                                        .items_center()
                                        .child(div().flex_1().child(this.search.clone()))
                                        .child(activate(
                                            control("find-titles", "Search"),
                                            cx,
                                            |this, _, cx| this.search(cx),
                                        )),
                                )
                            })
                            .when(this.state.catalog.is_some(), |v| {
                                v.child(this.filters(cx).pb_5())
                            })
                            .into_any_element();
                    }
                    if row > rows {
                        let mut tail = div().pb(px(96.));
                        if !loading && (failed || count == 0) {
                            let empty = if failed {
                                this.catalog_error.as_deref().unwrap_or_default().to_owned()
                            } else if this.browse_command()["builtin"] == true {
                                "No titles returned for this selection.".to_owned()
                            } else {
                                "No titles match this selection.".to_owned()
                            };
                            tail = tail.child(
                                div()
                                    .mt_10()
                                    .flex()
                                    .flex_col()
                                    .items_center()
                                    .gap_3()
                                    .text_center()
                                    .text_sm()
                                    .text_color(theme::muted())
                                    .child(empty)
                                    .when(failed, |v| {
                                        v.child(activate(
                                            control("retry", "Try again"),
                                            cx,
                                            |this, _, cx| {
                                                if this.sender.is_none() {
                                                    this.activate(cx);
                                                } else if let Some(command) =
                                                    this.retry_command.clone()
                                                {
                                                    this.dispatch(command, cx);
                                                }
                                            },
                                        ))
                                    }),
                            );
                        }
                        if !loading && (this.state.page > 1 || this.state.next) {
                            tail = tail.child(
                                div()
                                    .mt_8()
                                    .flex()
                                    .justify_center()
                                    .items_center()
                                    .gap_4()
                                    .when(this.state.page > 1, |v| {
                                        v.child(
                                            this.action(
                                                "previous",
                                                "Previous",
                                                json!({"action":"page","next":false}),
                                                cx,
                                            )
                                            .rounded_full(),
                                        )
                                    })
                                    .child(
                                        div()
                                            .text_sm()
                                            .text_color(theme::muted())
                                            .child(format!("Page {}", this.state.page)),
                                    )
                                    .when(this.state.next, |v| {
                                        v.child(
                                            this.action(
                                                "next",
                                                "Next",
                                                json!({"action":"page","next":true}),
                                                cx,
                                            )
                                            .rounded_full(),
                                        )
                                    }),
                            );
                        }
                        return tail.into_any_element();
                    }
                    let range = (row - 1) * columns..(row * columns).min(count);
                    let mut strip = div().flex().items_start().gap(px(gap)).h(px(if compact {
                        250.
                    } else {
                        384.
                    }));
                    if loading {
                        for _ in range {
                            strip = strip.child(
                                div()
                                    .w(px(width))
                                    .child(
                                        div()
                                            .h(px(width * 1.5))
                                            .rounded_lg()
                                            .bg(theme::surface_3()),
                                    )
                                    .child(
                                        div()
                                            .mt_2()
                                            .w(gpui::relative(0.8))
                                            .h_4()
                                            .rounded_md()
                                            .bg(theme::surface_3()),
                                    )
                                    .child(
                                        div()
                                            .mt_2()
                                            .w(gpui::relative(0.5))
                                            .h_3()
                                            .rounded_md()
                                            .bg(theme::surface_3()),
                                    ),
                            );
                        }
                        return strip
                            .with_animation(
                                ("loading-posters", row),
                                Animation::new(Duration::from_millis(1400))
                                    .repeat()
                                    .with_easing(gpui::pulsating_between(0.45, 1.)),
                                |v, t| v.opacity(t),
                            )
                            .into_any_element();
                    }
                    this.want_artwork(range.clone(), cx);
                    strip
                        .children(range.filter_map(|i| {
                            this.state
                                .results
                                .get(i)
                                .map(|item| this.poster(item, i, width, cx))
                        }))
                        .into_any_element()
                })
                .unwrap_or_else(|_| div().into_any_element())
            })
            .size_full(),
        )
    }

    fn stream_row(&self, stream: &Stream, cx: &mut Context<Self>) -> Div {
        let open = if stream.playable { "play" } else { "external" };
        let description = stream.description.as_deref().unwrap_or_default();
        div()
            .flex()
            .items_start()
            .gap_3()
            .p_3()
            .rounded(px(12.))
            .bg(theme::active_bg())
            .border_1()
            .border_color(theme::border())
            .child(
                div()
                    .flex_1()
                    .min_w_0()
                    .flex()
                    .flex_col()
                    .gap_1()
                    .child(
                        div()
                            .font_weight(FontWeight::MEDIUM)
                            .child(stream.label.clone()),
                    )
                    .children(description.lines().map(|line| {
                        div()
                            .text_color(theme::muted())
                            .text_size(px(12.))
                            .child(line.to_owned())
                    }))
                    .when_some(
                        stream
                            .reason
                            .as_ref()
                            .filter(|_| !stream.playable && !stream.external),
                        |column, reason| {
                            column.child(
                                div()
                                    .text_color(theme::muted())
                                    .text_size(px(12.))
                                    .child(reason.clone()),
                            )
                        },
                    )
                    .when(stream.external && !stream.playable, |column| {
                        column.child(
                            div()
                                .text_color(theme::muted())
                                .text_size(px(12.))
                                .child("Opens in your browser."),
                        )
                    }),
            )
            .child(if stream.playable || stream.external {
                self.action(
                    ("open-source", stream.index),
                    "",
                    json!({"action":open,"index":stream.index}),
                    cx,
                )
                .size(px(40.))
                .p_0()
                .justify_center()
                .rounded_full()
                .bg(theme::control_veil())
                .text_color(theme::accent())
                .child(if stream.external {
                    div().child("↗").into_any_element()
                } else {
                    svg()
                        .path("play")
                        .size(px(16.))
                        .text_color(theme::accent())
                        .into_any_element()
                })
                .into_any_element()
            } else {
                div()
                    .rounded_full()
                    .px_3()
                    .py_1()
                    .text_size(px(12.))
                    .text_color(theme::muted())
                    .bg(theme::surface())
                    .child("Can't play")
                    .into_any_element()
            })
    }

    fn sources(&self, title: &str, episode: bool, cx: &mut Context<Self>) -> Div {
        let mut groups: Vec<(&str, &str, Vec<&Stream>)> = Vec::new();
        for stream in &self.state.streams {
            if !self.resolution.is_empty() && self.resolution != stream.resolution {
                continue;
            }
            if let Some((_, _, rows)) = groups.iter_mut().find(|(id, _, _)| *id == stream.provider)
            {
                rows.push(stream);
            } else {
                groups.push((&stream.provider, &stream.provider_label, vec![stream]));
            }
        }
        let count: usize = groups.iter().map(|(_, _, rows)| rows.len()).sum();
        let busy = self.busy && self.command == "streams";
        let summary = if busy {
            "Asking your sources…".to_owned()
        } else if count == 0 && !self.state.streams.is_empty() {
            "No sources match this resolution.".to_owned()
        } else if count == 0 {
            if self.status.is_empty() {
                "No sources for this title.".to_owned()
            } else {
                self.status.clone()
            }
        } else {
            format!("{count} {}", if count == 1 { "source" } else { "sources" })
        };
        div()
            .p_5()
            .flex()
            .flex_col()
            .gap_3()
            .bg(theme::surface())
            .rounded(px(16.))
            .border_1()
            .border_color(theme::border())
            .child(
                div()
                    .flex()
                    .justify_between()
                    .items_center()
                    .gap_3()
                    .child(
                        div()
                            .flex_1()
                            .min_w_0()
                            .flex()
                            .flex_col()
                            .gap_1()
                            .child(
                                div()
                                    .text_lg()
                                    .font_weight(FontWeight::SEMIBOLD)
                                    .truncate()
                                    .child(if episode {
                                        title.to_owned()
                                    } else {
                                        "Sources".to_owned()
                                    }),
                            )
                            .child(div().text_color(theme::muted()).child(summary)),
                    )
                    .when(episode, |header| {
                        header.child(self.action(
                            "close-discover-sources",
                            "Close",
                            json!({"action":"close-streams"}),
                            cx,
                        ))
                    }),
            )
            .when(!self.state.streams.is_empty() && !busy, |column| {
                column.child(self.filter_control(Filter::Resolution, "All resolutions", cx))
            })
            .child(
                div()
                    .id("discover-source-list")
                    .max_h(px(512.))
                    .overflow_y_scroll().restrict_scroll_axis()
                    .child(
                        div()
                            .flex()
                            .flex_col()
                            .gap_4()
                            .children(groups.into_iter().map(|(_, name, streams)| {
                                div()
                                    .flex()
                                    .flex_col()
                                    .gap_2()
                                    .child(
                                        div()
                                            .text_size(px(12.))
                                            .font_weight(FontWeight::SEMIBOLD)
                                            .text_color(theme::muted())
                                            .child(name.to_uppercase()),
                                    )
                                    .children(
                                        streams
                                            .into_iter()
                                            .filter(|_| !busy)
                                            .map(|stream| self.stream_row(stream, cx)),
                                    )
                            })),
                    ),
            )
            .when(!busy, |column| {
                column.child(div().flex().justify_end().child(self.action(
                    "refresh-sources",
                    "Refresh sources",
                    json!({"action":"streams","refresh":true}),
                    cx,
                )))
            })
    }

    fn details(&self, item: &Details, cx: &mut Context<Self>) -> Div {
        let art = self
            .state
            .results
            .iter()
            .position(|result| result.id == item.id)
            .and_then(|index| self.artwork.get(&index));
        let year = item.year.as_deref().unwrap_or_default();
        let meta = [year.to_owned(), item.genres.join(" · ")]
            .into_iter()
            .filter(|text| !text.is_empty())
            .collect::<Vec<_>>()
            .join(" · ");
        div()
            .w_full()
            .max_w(px(1040.))
            .flex()
            .flex_col()
            .gap_6()
            .child(div().flex().child(self.action(
                "back",
                "Back to catalog",
                json!({"action":"back"}),
                cx,
            )))
            .child(
                div()
                    .flex()
                    .gap_6()
                    .items_start()
                    .child(div().w(px(170.)).flex_shrink_0().child(poster_image(
                        &item.label,
                        item.rating,
                        art,
                        170.,
                    )))
                    .child(
                        div()
                            .min_w_0()
                            .flex_1()
                            .flex()
                            .flex_col()
                            .gap_3()
                            .child(
                                div()
                                    .text_size(px(32.))
                                    .font_weight(FontWeight::BOLD)
                                    .child(item.label.clone()),
                            )
                            .when(!meta.is_empty(), |column| {
                                column.child(div().text_color(theme::muted()).child(meta))
                            })
                            .when_some(item.summary.as_ref(), |column, summary| {
                                column
                                    .child(div().text_color(theme::muted()).child(summary.clone()))
                            })
                            .when(
                                item.videos.is_empty() && self.state.stream_title.is_none(),
                                |column| {
                                    column.child(div().flex().child(self.action(
                                        "find-sources",
                                        "Find streams",
                                        json!({"action":"streams"}),
                                        cx,
                                    )))
                                },
                            ),
                    ),
            )
            .when(item.videos.is_empty(), |column| {
                column.when_some(self.state.stream_title.as_deref(), |column, title| {
                    column.child(self.sources(title, false, cx))
                })
            })
            .when(!item.videos.is_empty(), |column| {
                column
                    .child(
                        div()
                            .text_lg()
                            .font_weight(FontWeight::SEMIBOLD)
                            .child("Episodes"),
                    )
                    .child(div().flex().flex_col().gap_2().children(
                        item.videos.iter().enumerate().map(|(index, episode)| {
                            self.action(
                                ("discover-episode", index),
                                episode.label.clone(),
                                json!({"action":"streams","id":episode.id}),
                                cx,
                            )
                        }),
                    ))
            })
    }

    fn tmdb(&self, cx: &mut Context<Self>) -> Div {
        div()
            .p_5()
            .flex()
            .flex_col()
            .gap_3()
            .child(
                div()
                    .text_xl()
                    .font_weight(FontWeight::SEMIBOLD)
                    .child("TMDB settings"),
            )
            .child(self.credential.clone())
            .child(
                div()
                    .flex()
                    .gap_2()
                    .child(self.action(
                        "save-tmdb",
                        "Save credential",
                        json!({"action":"tmdb-settings"}),
                        cx,
                    ))
                    .when(self.state.tmdb_configured, |row| {
                        row.child(self.action(
                            "remove-tmdb",
                            "Remove credential",
                            json!({"action":"tmdb-settings","clear":true}),
                            cx,
                        ))
                    })
                    .child(activate(
                        control("close-tmdb", "Cancel"),
                        cx,
                        |this, _, cx| {
                            this.show_tmdb = false;
                            this.credential
                                .update(cx, |field, cx| field.set_value("", cx));
                            cx.notify();
                        },
                    )),
            )
    }

    fn close_addons(&mut self, cx: &mut Context<Self>) {
        if self.state.review.is_some() {
            self.dispatch(json!({"action":"cancel"}), cx);
            return;
        }
        self.show_addons = false;
        self.show_tmdb = false;
        self.credential
            .update(cx, |field, cx| field.set_value("", cx));
        cx.notify();
    }
}

impl Render for Discover {
    fn render(&mut self, window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let width: f32 = window.viewport_size().width.into();
        let (edge, available) = crate::media_shelf::frame(width);
        let episode_sources = self.state.stream_title.clone().filter(|_| {
            self.state
                .item
                .as_ref()
                .is_some_and(|item| !item.videos.is_empty())
        });
        div()
            .id("native-discover")
            .track_focus(&self.focus)
            .tab_group()
            .on_key_down(cx.listener(|this, event: &KeyDownEvent, window, cx| {
                match event.keystroke.key.as_str() {
                    "tab" if event.keystroke.modifiers.shift => window.focus_prev(),
                    "tab" => window.focus_next(),
                    "enter"
                        if this.show_search
                            && this.search.read(cx).focus_handle(cx).is_focused(window)
                            && !this.search.read(cx).is_composing() =>
                    {
                        this.search(cx)
                    }
                    key @ ("up" | "down" | "enter")
                        if this.open_filter.is_some()
                            && !this.year_field.read(cx).is_composing()
                            && !this.genre_search.read(cx).is_composing() =>
                    {
                        this.menu_key(this.open_filter.unwrap(), key, cx);
                    }
                    "escape" if this.show_addons || this.state.review.is_some() => {
                        this.close_addons(cx)
                    }
                    "escape" if this.open_filter.is_some() || this.show_search => {
                        this.open_filter = None;
                        this.show_search = false;
                        cx.notify();
                    }
                    "escape" if this.state.stream_title.is_some() => {
                        this.dispatch(json!({"action":"close-streams"}), cx)
                    }
                    "escape" if this.state.item.is_some() => {
                        this.dispatch(json!({"action":"back"}), cx)
                    }
                    _ => return,
                }
                cx.stop_propagation();
            }))
            .relative()
            .flex_1()
            .min_h_0()
            .min_w_0()
            .flex()
            .flex_col()
            .text_size(px(14.))
            .bg(theme::bg())
            .text_color(theme::text())
            .child(self.header(cx))
            .child(if self.state.item.is_some() {
                div()
                    .id("discover-scroll")
                    .track_scroll(&self.scroll)
                    .flex_1()
                    .min_h_0()
                    .overflow_y_scroll().restrict_scroll_axis()
                    .px(px(edge))
                    .pb_8()
                    .child(self.details(self.state.item.as_ref().unwrap(), cx))
                    .into_any_element()
            } else {
                self.catalog(available, cx).mx(px(edge)).into_any_element()
            })
            .when_some(
                episode_sources.as_ref().filter(|_| !self.show_addons),
                |screen, title| {
                    screen.child(overlay(
                        div()
                            .w(px(760.))
                            .max_w_full()
                            .child(self.sources(title, true, cx)),
                    ))
                },
            )
            .when(self.show_addons || self.state.review.is_some(), |screen| {
                screen.child(overlay(
                    div()
                        .id("discover-addons-panel")
                        .w(px(540.))
                        .max_w_full()
                        .max_h_full()
                        .min_h_0()
                        .overflow_y_scroll().restrict_scroll_axis()
                        .bg(theme::surface())
                        .rounded(px(16.))
                        .border_1()
                        .border_color(theme::border())
                        .child(div().flex().justify_end().px_4().pt_3().child(activate(
                            control("close-addons", "Close"),
                            cx,
                            |this, _, cx| this.close_addons(cx),
                        )))
                        .child(match &self.state.review {
                            Some(review) => div().p_5().child(self.review(review, cx)),
                            None if self.show_tmdb => self.tmdb(cx),
                            None => self.sidebar(cx),
                        })
                        .when(!self.status.is_empty(), |panel| {
                            panel.child(
                                div()
                                    .px_4()
                                    .pb_4()
                                    .text_size(px(12.))
                                    .text_color(theme::muted())
                                    .child(self.status.clone()),
                            )
                        }),
                ))
            })
            .when(
                !self.status.is_empty()
                    && self.catalog_error.is_none()
                    && !self.busy
                    && !self.show_addons
                    && self.state.review.is_none()
                    && episode_sources.is_none(),
                |screen| {
                    screen.child(
                        div()
                            .px_6()
                            .py_2()
                            .text_size(px(12.))
                            .text_color(theme::muted())
                            .child(self.status.clone()),
                    )
                },
            )
    }
}

fn overlay(content: impl IntoElement) -> impl IntoElement {
    gpui::deferred(
        div()
            .id("discover-overlay")
            .occlude()
            .absolute()
            .inset_0()
            .flex()
            .items_center()
            .justify_center()
            .p_6()
            .bg(gpui::black().opacity(0.63))
            .child(content),
    )
}

fn poster_image(
    label: &str,
    rating: Option<f64>,
    artwork: Option<&Arc<RenderImage>>,
    width: f32,
) -> Div {
    div()
        .relative()
        .w_full()
        .h(px(width * 1.5))
        .rounded(px(8.))
        .overflow_hidden()
        .bg(theme::surface())
        .child(match artwork {
            Some(image) => img(image.clone())
                .rounded_lg()
                .size_full()
                .object_fit(ObjectFit::Cover)
                .into_any_element(),
            None => div()
                .size_full()
                .p_3()
                .flex()
                .flex_col()
                .items_center()
                .justify_center()
                .gap_2()
                .text_color(theme::muted())
                .text_size(px(12.))
                .text_center()
                .child(svg().path("tv").size(px(30.)).text_color(theme::muted()))
                .child(label.to_owned())
                .into_any_element(),
        })
        .when_some(
            rating.filter(|rating| rating.is_finite() && *rating > 0. && *rating <= 10.),
            |poster, rating| {
                poster.child(
                    div()
                        .absolute()
                        .top_2()
                        .right_2()
                        .rounded_full()
                        .h_7()
                        .flex()
                        .items_center()
                        .border_1()
                        .border_color(theme::panel_border())
                        .bg(gpui::black().opacity(0.8))
                        .px_2()
                        .py_1()
                        .text_color(theme::text())
                        .text_size(px(11.))
                        .font_weight(FontWeight::SEMIBOLD)
                        .child(format!("★  {rating:.1}")),
                )
            },
        )
}

fn activate(
    element: Stateful<Div>,
    cx: &mut Context<Discover>,
    action: impl Fn(&mut Discover, &mut Window, &mut Context<Discover>) + 'static,
) -> Stateful<Div> {
    element.on_click(
        cx.listener(move |this, event: &gpui::ClickEvent, window, cx| {
            if event.standard_click() {
                action(this, window, cx);
            }
        }),
    )
}

fn control(id: impl Into<ElementId>, label: impl Into<SharedString>) -> Stateful<Div> {
    div()
        .id(id)
        .h(px(36.))
        .px_3()
        .flex()
        .items_center()
        .rounded(px(8.))
        .bg(theme::surface())
        .cursor_pointer()
        .border_1()
        .border_color(theme::border())
        .tab_index(0)
        .hover(|style| style.bg(theme::active_bg()))
        .focus(|style| style.border_color(theme::accent()))
        .when_some(
            {
                let label = label.into();
                (!label.is_empty()).then_some(label)
            },
            |v, label| v.child(div().truncate().child(label)),
        )
}

fn public_https(address: &str) -> bool {
    Url::parse(address).is_ok_and(|url| {
        url.scheme() == "https"
            && url.username().is_empty()
            && url.password().is_none()
            && url.fragment().is_none()
    })
}
