use crate::ui::ScrollAxisExt as _;
use crate::theme;
use std::{
    collections::{BTreeSet, HashMap},
    io::Write,
    ops::Range,
    path::{Path, PathBuf},
    process::Stdio,
    sync::Arc,
    time::{Duration, SystemTime, UNIX_EPOCH},
};

use gpui::{
    Context, Div, ElementId, Entity, EventEmitter, FocusHandle, FontWeight, KeyDownEvent,
    ListAlignment, ListState, ObjectFit, PathPromptOptions, RenderImage, SharedString, Stateful,
    StyledImage, Subscription, Window, div, img, list, prelude::*, px, relative, svg,
};
use serde::Deserialize;
use serde_json::{Value, json};
use url::Url;

use crate::{sidecar, text_field::TextField};

const HALF_HOUR: i64 = 30 * 60 * 1000;
const GUIDE_SPAN: i64 = HALF_HOUR * 4;

pub enum LiveTvAction {
    Back,
    Play {
        url: Url,
        title: String,
    },
    DesktopPage {
        id: String,
        offset: usize,
        request: u64,
    },
}

#[derive(Deserialize)]
struct Source {
    id: String,
    name: String,
}

#[derive(Clone, Deserialize)]
pub struct DesktopSource {
    id: String,
    name: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DesktopPage {
    source_id: String,
    offset: usize,
    total: usize,
    channels: Vec<Channel>,
    programmes: HashMap<String, Vec<Programme>>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Channel {
    id: String,
    name: String,
    group: String,
    #[serde(default)]
    url: String,
    #[serde(default)]
    geo: bool,
    #[serde(default)]
    guide_key: String,
    favorite: bool,
    #[serde(default)]
    played: i64,
}

#[derive(Deserialize)]
struct Programme {
    #[serde(default)]
    slot: String,
    title: String,
    start: i64,
    end: i64,
}

#[derive(Default, Deserialize)]
#[serde(default)]
struct Snapshot {
    sources: Vec<Source>,
    selected: Option<String>,
    channels: Vec<Channel>,
    programmes: HashMap<String, Vec<Programme>>,
    warning: String,
    error: Option<String>,
}

#[derive(Clone, Copy, Default, PartialEq, Eq)]
enum Collection {
    #[default]
    Channels,
    Favorites,
    Recent,
}

#[derive(Default)]
struct SourceForm {
    id: Option<String>,
    playlist_file: Option<PathBuf>,
    guide_file: Option<PathBuf>,
    remove_guide: bool,
}

pub struct LiveTv {
    scope: String,
    snapshot: Snapshot,
    desktop_sources: Vec<DesktopSource>,
    desktop_error: Option<String>,
    desktop_request: u64,
    desktop_offset: usize,
    desktop_total: usize,
    schedule: Option<String>,
    query: String,
    search: Entity<TextField>,
    name: Entity<TextField>,
    playlist: Entity<TextField>,
    guide: Entity<TextField>,
    _search: Subscription,
    focus: FocusHandle,
    scroll: ListState,
    rows: Vec<(Option<String>, Range<usize>)>,
    columns: usize,
    geo: usize,
    sort: usize,
    subgroup: Option<String>,
    open_filter: Option<&'static str>,
    option_query: Entity<TextField>,
    _options: Subscription,
    guide_grid: bool,
    guide_offset: i64,
    managing: bool,
    timer: Option<gpui::Task<()>>,
    tv_art: Option<Arc<RenderImage>>,
    search_keys: Vec<String>,
    filtered: Vec<usize>,
    group: Option<String>,
    groups: Vec<String>,
    collection: Collection,
    form: Option<SourceForm>,
    generation: usize,
    confirming_removal: bool,
    loaded: bool,
    pending: bool,
    notice: String,
}

impl EventEmitter<LiveTvAction> for LiveTv {}

impl LiveTv {
    pub fn new(scope: String, cx: &mut Context<Self>) -> Self {
        let search = cx.new(|cx| TextField::new("", "Search channels", cx));
        let observer = cx.observe(&search, |this, search, cx| {
            let next = search.read(cx).value().trim().to_lowercase();
            if next != this.query {
                this.query = next;
                this.filter(true);
                cx.notify();
            }
        });
        let option_query = cx.new(|cx| TextField::new("", "Search categories", cx));
        let options = cx.observe(&option_query, |_, _, cx| cx.notify());
        Self {
            option_query,
            _options: options,
            scope,
            snapshot: Snapshot::default(),
            desktop_sources: Vec::new(),
            desktop_error: None,
            desktop_request: 0,
            desktop_offset: 0,
            desktop_total: 0,
            schedule: None,
            query: String::new(),
            search,
            name: cx.new(|cx| TextField::new("", "Source name", cx)),
            playlist: cx.new(|cx| TextField::new("", "https://provider.example/playlist.m3u", cx)),
            guide: cx.new(|cx| TextField::new("", "https://provider.example/guide.xml", cx)),
            _search: observer,
            focus: cx.focus_handle(),
            scroll: ListState::new(0, ListAlignment::Top, px(180.)),
            rows: Vec::new(),
            columns: 1,
            geo: 0,
            sort: 0,
            subgroup: None,
            open_filter: None,
            guide_grid: false,
            guide_offset: 0,
            managing: false,
            timer: None,
            tv_art: television_art(),
            search_keys: Vec::new(),
            filtered: Vec::new(),
            group: None,
            groups: Vec::new(),
            collection: Collection::Channels,
            form: None,
            generation: 0,
            confirming_removal: false,
            loaded: false,
            pending: false,
            notice: String::new(),
        }
    }

    pub fn activate(&mut self, cx: &mut Context<Self>) {
        if !self.loaded && !self.pending {
            self.load(json!({"action": "list"}), "Loading live TV…", cx);
        }
    }

    pub fn focus(&self, window: &mut Window) {
        self.focus.focus(window);
    }

    fn select(&mut self, id: String, cx: &mut Context<Self>) {
        self.open_filter = None;
        if self.desktop_sources.iter().any(|source| source.id == id) {
            self.read_desktop_page(id, 0, cx);
            return;
        }
        self.load(json!({"action": "load", "id": id}), "Loading channels…", cx);
    }

    pub fn desktop_sources(
        &mut self,
        sources: &crate::discover::DesktopSources,
        cx: &mut Context<Self>,
    ) {
        let desktop = self.current_desktop_source().is_some();
        self.desktop_sources.clone_from(&sources.live_sources);
        self.desktop_error.clone_from(&sources.error);
        if desktop && self.current_desktop_source().is_none() {
            self.snapshot.selected = None;
            self.snapshot.channels.clear();
            self.snapshot.programmes.clear();
            self.schedule = None;
            self.groups.clear();
            self.filter(true);
        }
        if self.loaded
            && self.snapshot.selected.is_none()
            && !self.pending
            && let Some(source) = self.desktop_sources.first()
        {
            self.select(source.id.clone(), cx);
        }
        cx.notify();
    }

    fn current_desktop_source(&self) -> Option<&str> {
        self.snapshot
            .selected
            .as_deref()
            .filter(|id| self.desktop_sources.iter().any(|source| source.id == *id))
    }

    fn read_desktop_page(&mut self, id: String, offset: usize, cx: &mut Context<Self>) {
        if self.pending {
            return;
        }
        self.desktop_request = self.desktop_request.wrapping_add(1);
        self.pending = true;
        self.notice = "Loading channels from Electron…".into();
        cx.emit(LiveTvAction::DesktopPage {
            id,
            offset,
            request: self.desktop_request,
        });
        cx.notify();
    }

    pub fn desktop_page(
        &mut self,
        request: u64,
        page: Option<DesktopPage>,
        error: Option<String>,
        cx: &mut Context<Self>,
    ) {
        if request != self.desktop_request || !self.pending {
            return;
        }
        self.pending = false;
        self.notice = error.unwrap_or_default();
        if let Some(mut page) = page
            && self
                .desktop_sources
                .iter()
                .any(|source| source.id == page.source_id)
        {
            self.desktop_offset = page.offset;
            self.desktop_total = page.total;
            for channel in &mut page.channels {
                channel.guide_key.clone_from(&channel.id);
            }
            self.snapshot.selected = Some(page.source_id);
            self.snapshot.channels = page.channels;
            self.snapshot.programmes = page.programmes;
            self.schedule = None;
            self.index_channels();
            self.group = None;
            self.subgroup = None;
            self.collection = Collection::Channels;
            self.filter(true);
        }
        cx.notify();
    }

    fn load(&mut self, request: Value, status: &str, cx: &mut Context<Self>) {
        if self.pending {
            return;
        }
        self.pending = true;
        self.notice = status.into();
        let auto_select = matches!(request["action"].as_str(), Some("list" | "remove"));
        let requested_source = (request["action"] == "load")
            .then(|| request["id"].as_str().map(str::to_owned))
            .flatten();
        let scope = self.scope.clone();
        let task = cx
            .background_executor()
            .spawn(async move { run(request, &scope) });
        cx.spawn(async move |this, cx| {
            let result = task.await;
            let _ = this.update(cx, |this, cx| {
                this.pending = false;
                match result {
                    Ok(snapshot) => {
                        let changed = this.snapshot.selected != snapshot.selected;
                        this.notice = snapshot.warning.clone();
                        this.snapshot = snapshot;
                        this.index_channels();
                        if changed
                            || this
                                .group
                                .as_ref()
                                .is_some_and(|group| !this.groups.contains(group))
                        {
                            this.group = None;
                            this.subgroup = None;
                            this.collection = Collection::Channels;
                            this.guide_offset = 0;
                        }
                        this.filter(changed);
                        this.loaded = true;
                        if this.form.take().is_some() {
                            this.playlist
                                .update(cx, |field, cx| field.set_value("", cx));
                            this.guide.update(cx, |field, cx| field.set_value("", cx));
                        }
                        this.confirming_removal = false;
                        if auto_select
                            && this.snapshot.selected.is_none()
                            && let Some(id) = this
                                .snapshot
                                .sources
                                .first()
                                .map(|source| source.id.clone())
                                .or_else(|| {
                                    this.desktop_sources.first().map(|source| source.id.clone())
                                })
                        {
                            this.select(id, cx);
                        }
                    }
                    Err(error) => {
                        this.notice = error;
                        if let Some(id) = requested_source
                            && this.snapshot.selected.as_ref() != Some(&id)
                        {
                            this.snapshot.selected = Some(id);
                            this.snapshot.channels.clear();
                            this.snapshot.programmes.clear();
                            this.groups.clear();
                            this.group = None;
                            this.collection = Collection::Channels;
                            this.filter(true);
                        }
                    }
                }
                cx.notify();
            });
        })
        .detach();
        cx.notify();
    }

    fn form(&mut self, editing: bool, cx: &mut Context<Self>) {
        if self.pending {
            return;
        }
        let source = self
            .snapshot
            .sources
            .iter()
            .find(|source| self.snapshot.selected.as_deref() == Some(source.id.as_str()))
            .filter(|_| editing);
        self.generation = self.generation.wrapping_add(1);
        self.name.update(cx, |field, cx| {
            field.set_value(source.map_or("", |entry| entry.name.as_str()), cx)
        });
        self.playlist
            .update(cx, |field, cx| field.set_value("", cx));
        self.guide.update(cx, |field, cx| field.set_value("", cx));
        self.form = Some(SourceForm {
            id: source.map(|source| source.id.clone()),
            ..SourceForm::default()
        });
        self.confirming_removal = false;
        self.notice.clear();
        cx.notify();
    }

    fn cancel_form(&mut self, cx: &mut Context<Self>) {
        if self.pending {
            return;
        }
        self.form = None;
        self.generation = self.generation.wrapping_add(1);
        self.playlist
            .update(cx, |field, cx| field.set_value("", cx));
        self.guide.update(cx, |field, cx| field.set_value("", cx));
        self.notice.clear();
        cx.notify();
    }

    fn choose_file(&mut self, guide: bool, cx: &mut Context<Self>) {
        if self.pending {
            return;
        }
        let generation = self.generation;
        let result = cx.prompt_for_paths(PathPromptOptions {
            files: true,
            directories: false,
            multiple: false,
            prompt: Some(
                if guide {
                    "Choose XMLTV guide"
                } else {
                    "Choose M3U playlist"
                }
                .into(),
            ),
        });
        cx.spawn(async move |this, cx| {
            let Ok(result) = result.await else { return };
            let _ = this.update(cx, |this, cx| {
                if this.generation != generation {
                    return;
                }
                match result {
                    Ok(Some(paths)) => {
                        if let Some(form) = &mut this.form {
                            let path = paths.into_iter().next();
                            if guide {
                                form.guide_file = path;
                                form.remove_guide = false;
                            } else {
                                form.playlist_file = path;
                            }
                        }
                    }
                    Ok(None) => {}
                    Err(_) => this.notice = "Could not open the file picker.".into(),
                }
                cx.notify();
            });
        })
        .detach();
    }

    fn save(&mut self, cx: &mut Context<Self>) {
        let Some(form) = &self.form else { return };
        let target = |field: &Entity<TextField>, file: Option<&Path>| {
            if let Some(file) = file {
                json!({"file": file})
            } else {
                json!({"url": field.read(cx).value().trim()})
            }
        };
        let request = json!({
            "action": "save", "id": form.id,
            "name": self.name.read(cx).value(),
            "playlist": target(&self.playlist, form.playlist_file.as_deref()),
            "guide": target(&self.guide, form.guide_file.as_deref()),
            "removeGuide": form.remove_guide,
        });
        self.load(request, "Reading the source…", cx);
    }

    fn index_channels(&mut self) {
        self.search_keys = self
            .snapshot
            .channels
            .iter()
            .map(|c| format!("{} {}", c.name, c.group).to_lowercase())
            .collect();
        self.groups = self
            .snapshot
            .channels
            .iter()
            .filter_map(|c| categories(&c.group).next())
            .collect::<BTreeSet<_>>()
            .into_iter()
            .map(str::to_owned)
            .collect();
    }

    fn filter(&mut self, reset: bool) {
        let terms: Vec<_> = self.query.split_whitespace().collect();
        self.filtered = self
            .snapshot
            .channels
            .iter()
            .enumerate()
            .filter_map(|(i, c)| {
                let collection = match self.collection {
                    Collection::Channels => true,
                    Collection::Favorites => c.favorite,
                    Collection::Recent => c.played > 0,
                };
                (collection
                    && (self.geo == 0 || c.geo == (self.geo == 2))
                    && self
                        .group
                        .as_deref()
                        .is_none_or(|group| categories(&c.group).next() == Some(group))
                    && self
                        .subgroup
                        .as_deref()
                        .is_none_or(|sub| categories(&c.group).skip(1).any(|v| v == sub))
                    && terms
                        .iter()
                        .all(|word| self.search_keys.get(i).is_some_and(|s| s.contains(word))))
                .then_some(i)
            })
            .collect();
        let channels = &self.snapshot.channels;
        let keys = &self.search_keys;
        self.filtered.sort_by(|&a, &b| {
            let (first, second) = (&channels[a], &channels[b]);
            let order = if self.sort == 0 {
                category(first).cmp(category(second))
            } else {
                std::cmp::Ordering::Equal
            };
            order
                .then_with(|| {
                    if self.collection == Collection::Recent {
                        second.played.cmp(&first.played)
                    } else {
                        std::cmp::Ordering::Equal
                    }
                })
                .then_with(|| {
                    if self.sort == 2 {
                        keys[b].cmp(&keys[a])
                    } else {
                        keys[a].cmp(&keys[b])
                    }
                })
        });
        self.layout_rows(reset);
    }

    fn layout_rows(&mut self, reset: bool) {
        let old_position = self.scroll.logical_scroll_top();
        self.rows.clear();
        let mut start = 0;
        while start < self.filtered.len() {
            let name = category(&self.snapshot.channels[self.filtered[start]]);
            let section = self.sort == 0 && !self.guide_grid;
            let heading = (section
                && (start == 0
                    || category(&self.snapshot.channels[self.filtered[start - 1]]) != name))
                .then(|| name.to_owned());
            let mut end = start + 1;
            let limit = if self.guide_grid {
                1
            } else {
                self.columns.max(1)
            };
            while end < self.filtered.len()
                && end - start < limit
                && (!section || category(&self.snapshot.channels[self.filtered[end]]) == name)
            {
                end += 1;
            }
            self.rows.push((heading, start..end));
            start = end;
        }
        self.scroll.reset(self.rows.len());
        if !reset && old_position.item_ix < self.rows.len() {
            self.scroll.scroll_to(old_position);
        }
    }

    fn favorite(&mut self, id: String, saved: bool, cx: &mut Context<Self>) {
        if self.current_desktop_source().is_some() {
            return;
        }
        let Some(source) = self.snapshot.selected.clone() else {
            return;
        };
        let request = json!({"action": "favorite", "id": source, "channel": id, "favorite": saved});
        let scope = self.scope.clone();
        let task = cx
            .background_executor()
            .spawn(async move { run(request, &scope) });
        cx.spawn(async move |this, cx| {
            let result = task.await;
            let _ = this.update(cx, |this, cx| {
                if this.snapshot.selected.as_deref() != Some(source.as_str()) {
                    return;
                }
                if let Err(error) = result {
                    this.notice = error;
                } else if let Some(channel) = this
                    .snapshot
                    .channels
                    .iter_mut()
                    .find(|channel| channel.id == id)
                {
                    channel.favorite = saved;
                    this.filter(false);
                }
                cx.notify();
            });
        })
        .detach();
    }

    fn play(&mut self, id: &str, cx: &mut Context<Self>) {
        if self.current_desktop_source().is_some() {
            return;
        }
        let Some(source) = self.snapshot.selected.as_deref() else {
            return;
        };
        let Some(channel) = self
            .snapshot
            .channels
            .iter_mut()
            .find(|channel| channel.id == id)
        else {
            return;
        };
        let Ok(url) = Url::parse(&channel.url) else {
            self.notice = "This channel has an invalid stream address.".into();
            cx.notify();
            return;
        };
        channel.played = clock();
        let title = channel.name.clone();
        let request = json!({"action": "played", "id": source, "channel": id});
        let scope = self.scope.clone();
        cx.background_executor()
            .spawn(async move {
                let _ = run(request, &scope);
            })
            .detach();
        self.filter(false);
        cx.emit(LiveTvAction::Play { url, title });
    }

    fn toolbar(&self, cx: &mut Context<Self>) -> Div {
        let selected = self.snapshot.selected.as_deref();
        let title = self
            .snapshot
            .sources
            .iter()
            .map(|s| (&s.id, &s.name))
            .chain(self.desktop_sources.iter().map(|s| (&s.id, &s.name)))
            .find(|(id, _)| Some(id.as_str()) == selected)
            .map_or("Live TV", |(_, name)| name);
        let count = if self.current_desktop_source().is_some()
            && self.query.is_empty()
            && self.group.is_none()
            && self.geo == 0
            && self.collection == Collection::Channels
        {
            self.desktop_total
        } else {
            self.filtered.len()
        };
        div()
            .py_3()
            .flex_shrink_0()
            .flex()
            .items_center()
            .gap_3()
            .child(
                div()
                    .flex_1()
                    .min_w_0()
                    .child(
                        div()
                            .truncate()
                            .text_xl()
                            .font_weight(FontWeight::SEMIBOLD)
                            .child(title.to_owned()),
                    )
                    .child(div().mt_1().text_sm().text_color(theme::muted()).child(
                        if self.pending {
                            "Loading channels".into()
                        } else {
                            format!(
                                "{count} channel{}{}",
                                if count == 1 { "" } else { "s" },
                                if self.query.is_empty() {
                                    ""
                                } else {
                                    " matching"
                                }
                            )
                        },
                    )),
            )
            .when(selected.is_some() && self.form.is_none(), |v| {
                v.child(div().w(px(220.)).child(self.search.clone()))
            })
            .when(self.form.is_none(), |v| {
                v.child(
                    button("manage-sources", "Sources", self.managing).on_click(cx.listener(
                        |this, _, _, cx| {
                            this.managing = !this.managing;
                            this.open_filter = None;
                            cx.notify();
                        },
                    )),
                )
            })
            .when(self.form.is_some(), |v| {
                v.child(
                    button("live-back", "Back", false)
                        .on_click(cx.listener(|this, _, _, cx| this.cancel_form(cx))),
                )
            })
    }

    fn source_bar(&self, cx: &mut Context<Self>) -> Stateful<Div> {
        div()
            .id("live-sources")
            .flex()
            .gap_2()
            .py_2()
            .overflow_x_scroll().restrict_scroll_axis()
            .children(
                self.snapshot
                    .sources
                    .iter()
                    .enumerate()
                    .map(|(index, source)| {
                        let id = source.id.clone();
                        button(
                            ("source", index),
                            source.name.clone(),
                            Some(&id) == self.snapshot.selected.as_ref(),
                        )
                        .on_click(cx.listener(move |this, _, _, cx| this.select(id.clone(), cx)))
                    }),
            )
            .children(
                self.desktop_sources
                    .iter()
                    .enumerate()
                    .map(|(index, source)| {
                        let id = source.id.clone();
                        button(
                            ("electron-source", index),
                            source.name.clone(),
                            Some(&id) == self.snapshot.selected.as_ref(),
                        )
                        .on_click(cx.listener(move |this, _, _, cx| this.select(id.clone(), cx)))
                    }),
            )
    }

    fn card(&self, index: usize, width: f32, now: i64, cx: &mut Context<Self>) -> Div {
        let channel = &self.snapshot.channels[index];
        let local = self.current_desktop_source().is_none();
        let entries = self
            .snapshot
            .programmes
            .get(&channel.guide_key)
            .map(Vec::as_slice)
            .unwrap_or_default();
        let current = entries.iter().find(|p| p.start <= now && p.end > now);
        let next = entries.iter().find(|p| p.start > now);
        let id = channel.id.clone();
        let favorite = channel.id.clone();
        let schedule = channel.id.clone();
        let saved = channel.favorite;
        let card = div()
            .id(("channel", index))
            .group("channel-card")
            .size_full()
            .min_w_0()
            .rounded_xl()
            .p_3()
            .flex()
            .flex_col()
            .gap_3()
            .border_1()
            .border_color(theme::panel_border())
            .bg(theme::panel())
            .when(local || !entries.is_empty(), |c| {
                c.tab_index(0)
                    .cursor_pointer()
                    .hover(|s| s.border_color(theme::accent()))
                    .focus(|s| s.border_color(theme::accent()))
                    .active(|s| s.bg(theme::active_bg()))
                    .on_click(cx.listener(move |this, e: &gpui::ClickEvent, _, cx| {
                        if e.standard_click() {
                            if local {
                                this.play(&id, cx);
                            } else {
                                this.schedule = Some(id.clone());
                                cx.notify();
                            }
                        }
                    }))
            });
        let mut card = card;
        let mut top = div()
            .flex()
            .items_center()
            .gap_3()
            .child(
                div()
                    .size(px(48.))
                    .flex_shrink_0()
                    .flex()
                    .justify_center()
                    .items_center()
                    .rounded_lg()
                    .bg(theme::surface_2())
                    .child(self.tv_icon(32.)),
            )
            .child(
                div()
                    .flex_1()
                    .min_w_0()
                    .child(
                        div()
                            .truncate()
                            .text_sm()
                            .font_weight(FontWeight::SEMIBOLD)
                            .child(channel.name.clone()),
                    )
                    .child(
                        div()
                            .truncate()
                            .text_xs()
                            .text_color(theme::faint())
                            .child(categories(&channel.group).collect::<Vec<_>>().join(" · ")),
                    ),
            );
        if local {
            top = top
                .child(
                    div()
                        .size_8()
                        .rounded_full()
                        .flex_shrink_0()
                        .opacity(0.)
                        .group_hover("channel-card", |s| s.opacity(1.))
                        .bg(theme::surface_3())
                        .flex()
                        .items_center()
                        .justify_center()
                        .child(svg().path("play").size_4().text_color(theme::text())),
                )
                .child(div().w_8());
        }
        card = card.child(top);
        if let Some(p) = current {
            let progress = ((now - p.start) as f32 / (p.end - p.start) as f32).clamp(0., 1.);
            let times = format!(
                "{} - {}{}",
                time_label(p.start),
                time_label(p.end),
                next.map_or(String::new(), |n| format!(" · Next: {}", n.title))
            );
            card = card.child(
                div()
                    .mt_auto()
                    .min_w_0()
                    .child(
                        div()
                            .truncate()
                            .text_xs()
                            .font_weight(FontWeight::MEDIUM)
                            .child(p.title.clone()),
                    )
                    .child(
                        div()
                            .mt_1()
                            .h_1()
                            .rounded_full()
                            .bg(theme::surface_3())
                            .child(
                                div()
                                    .w(relative(progress))
                                    .h_full()
                                    .rounded_full()
                                    .bg(theme::accent()),
                            ),
                    )
                    .child(
                        div()
                            .mt_1()
                            .text_size(px(11.))
                            .text_color(theme::faint())
                            .truncate()
                            .child(times),
                    ),
            );
        } else if let Some(p) = next {
            card = card.child(
                div()
                    .text_xs()
                    .text_color(theme::muted())
                    .truncate()
                    .child(format!("Next: {} · {}", p.slot, p.title)),
            );
        }
        div()
            .relative()
            .group("channel-actions")
            .w(px(width))
            .flex_shrink_0()
            .child(card)
            .when(local, |v| {
                v.child(
                    button(("favorite", index), if saved { "★" } else { "☆" }, false)
                        .absolute()
                        .top_5()
                        .right_3()
                        .size_8()
                        .p_0()
                        .justify_center()
                        .rounded_full()
                        .text_lg()
                        .border_0()
                        .bg(gpui::transparent_black())
                        .text_color(if saved {
                            theme::accent()
                        } else {
                            theme::muted()
                        })
                        .when(!saved, |b| {
                            b.opacity(0.)
                                .group_hover("channel-actions", |s| s.opacity(1.))
                                .focus(|s| s.opacity(1.).bg(theme::surface_3()))
                        })
                        .on_click(cx.listener(move |this, _, _, cx| {
                            this.favorite(favorite.clone(), !saved, cx)
                        })),
                )
            })
            .when(local && !entries.is_empty(), |v| {
                v.child(
                    button(("schedule", index), "Guide", false)
                        .absolute()
                        .right_3()
                        .bottom_2()
                        .h_6()
                        .text_xs()
                        .opacity(0.)
                        .group_hover("channel-actions", |s| s.opacity(1.))
                        .focus(|s| s.opacity(1.))
                        .on_click(cx.listener(move |this, _, _, cx| {
                            this.schedule = Some(schedule.clone());
                            cx.notify();
                        })),
                )
            })
    }

    fn tv_icon(&self, extent: f32) -> gpui::AnyElement {
        match &self.tv_art {
            Some(image) => img(image.clone())
                .size(px(extent))
                .object_fit(ObjectFit::Contain)
                .opacity(0.8)
                .into_any_element(),
            None => svg()
                .path("tv")
                .size(px(extent))
                .text_color(theme::muted())
                .into_any_element(),
        }
    }

    fn guide_row(&self, index: usize, width: f32, start: i64, cx: &mut Context<Self>) -> Div {
        let channel = &self.snapshot.channels[index];
        let timeline = (width - 180.).max(1.);
        let mut track = div()
            .relative()
            .w(px(timeline))
            .h(px(60.))
            .overflow_hidden()
            .bg(theme::surface_2());
        let entries = self
            .snapshot
            .programmes
            .get(&channel.guide_key)
            .into_iter()
            .flatten();
        let mut has_programme = false;
        for (n, p) in entries
            .enumerate()
            .filter(|(_, p)| p.end > start && p.start < start + GUIDE_SPAN && p.end > p.start)
        {
            let left = (p.start.max(start) - start) as f32 / GUIDE_SPAN as f32 * timeline;
            let right =
                (p.end.min(start + GUIDE_SPAN) - start) as f32 / GUIDE_SPAN as f32 * timeline;
            let id = channel.id.clone();
            track = track.child(
                button(("listing", n), p.title.clone(), false)
                    .absolute()
                    .left(px(left))
                    .top_1()
                    .w(px((right - left - 2.).max(1.)))
                    .h(px(52.))
                    .rounded_lg()
                    .overflow_hidden()
                    .on_click(cx.listener(move |this, _, _, cx| {
                        this.schedule = Some(id.clone());
                        cx.notify();
                    })),
            );
            has_programme = true;
        }
        if !has_programme {
            track = track.child(note("No guide listings"));
        }
        let id = channel.id.clone();
        div()
            .flex()
            .items_center()
            .border_b_1()
            .border_color(theme::border())
            .child(
                button(("guide-channel", index), channel.name.clone(), false)
                    .w(px(180.))
                    .min_w_0()
                    .truncate()
                    .on_click(cx.listener(move |this, _, _, cx| {
                        this.schedule = Some(id.clone());
                        cx.notify();
                    })),
            )
            .child(track)
    }

    fn schedule_page(&self, id: &str, cx: &mut Context<Self>) -> Div {
        let mut page = div()
            .id("channel-guide")
            .overflow_y_scroll().restrict_scroll_axis()
            .flex_1()
            .p_4()
            .child(
                button("back-to-channels", "Back to channels", false).on_click(cx.listener(
                    |this, _, _, cx| {
                        this.schedule = None;
                        cx.notify();
                    },
                )),
            );
        let Some(channel) = self.snapshot.channels.iter().find(|c| c.id == id) else {
            return div()
                .flex_1()
                .child(page.child(note("Channel unavailable.")));
        };
        let play = channel.id.clone();
        page = page.child(
            div()
                .flex()
                .items_center()
                .gap_3()
                .py_3()
                .child(div().text_xl().child(channel.name.clone()))
                .when(self.current_desktop_source().is_none(), |row| {
                    row.child(
                        button("play-guide-channel", "Watch live", true)
                            .on_click(cx.listener(move |this, _, _, cx| this.play(&play, cx))),
                    )
                }),
        );
        let now = clock();
        if let Some(programmes) = self.snapshot.programmes.get(&channel.guide_key) {
            for programme in programmes.iter().filter(|p| p.end > now) {
                let label = if programme.start <= now {
                    format!("On now · {}", programme.slot)
                } else {
                    programme.slot.clone()
                };
                page = page.child(
                    div()
                        .py_2()
                        .border_b_1()
                        .border_color(theme::border())
                        .child(div().text_sm().text_color(theme::muted()).child(label))
                        .child(programme.title.clone()),
                );
            }
        }
        div().flex_1().min_h_0().flex().flex_col().child(page)
    }

    fn menu(&self, key: &'static str, label: String, cx: &mut Context<Self>) -> Div {
        let opened = self.open_filter == Some(key);
        let mut wrapper = div().relative().child(
            button(key, label, false)
                .h_8()
                .rounded_full()
                .min_w(px(144.))
                .justify_between()
                .child(div().ml_2().text_color(theme::muted()).child(if opened {
                    "⌃"
                } else {
                    "⌄"
                }))
                .on_click(cx.listener(move |this, _, _, cx| {
                    this.open_filter = (!opened).then_some(key);
                    this.option_query.update(cx, |f, cx| f.set_value("", cx));
                    cx.notify();
                })),
        );
        if opened {
            let options: Vec<String> = match key {
                "group" => std::iter::once("All categories".into())
                    .chain(self.groups.iter().cloned())
                    .collect(),
                "subgroup" => std::iter::once("All subcategories".into())
                    .chain(
                        self.snapshot
                            .channels
                            .iter()
                            .filter(|c| categories(&c.group).next() == self.group.as_deref())
                            .flat_map(|c| categories(&c.group).skip(1))
                            .collect::<BTreeSet<_>>()
                            .into_iter()
                            .map(str::to_owned),
                    )
                    .collect(),
                "availability" => GEO.iter().map(|v| (*v).into()).collect(),
                "order" => SORT.iter().map(|v| (*v).into()).collect(),
                _ => COLLECTION
                    .iter()
                    .take(if self.current_desktop_source().is_some() {
                        2
                    } else {
                        3
                    })
                    .map(|v| (*v).into())
                    .collect(),
            };
            let searchable = matches!(key, "group" | "subgroup");
            let query = self.option_query.read(cx).value().trim().to_lowercase();
            let mut menu = div()
                .id("live-filter-popup")
                .occlude()
                .absolute()
                .top(px(36.))
                .left_0()
                .w(px(216.))
                .p_1()
                .rounded_lg()
                .bg(theme::surface_2())
                .border_1()
                .border_color(theme::border())
                .shadow_lg()
                .on_mouse_down_out(cx.listener(|this, _, _, cx| {
                    this.open_filter = None;
                    cx.notify();
                }))
                .when(searchable, |v| v.child(self.option_query.clone()));
            let mut rows = div()
                .id("live-filter-scroll")
                .max_h(px(208.))
                .overflow_y_scroll().restrict_scroll_axis();
            let mut matches = 0;
            for (i, opt) in options
                .into_iter()
                .enumerate()
                .filter(|(_, v)| v.to_lowercase().contains(&query))
            {
                let selected = opt.clone();
                rows = rows.child(
                    button(("live-option", i), opt, false)
                        .w_full()
                        .border_0()
                        .rounded_md()
                        .on_click(cx.listener(move |this, _, _, cx| {
                            match key {
                                "group" => {
                                    this.group = (i > 0).then(|| selected.clone());
                                    this.subgroup = None;
                                }
                                "subgroup" => this.subgroup = (i > 0).then(|| selected.clone()),
                                "availability" => this.geo = i,
                                "order" => this.sort = i,
                                _ => {
                                    this.collection = [
                                        Collection::Channels,
                                        Collection::Favorites,
                                        Collection::Recent,
                                    ][i]
                                }
                            }
                            this.open_filter = None;
                            this.filter(true);
                            cx.notify();
                        })),
                );
                matches += 1;
            }
            if matches == 0 {
                rows = rows.child(note("No matching categories"));
            }
            menu = menu.child(rows);
            wrapper = wrapper.child(gpui::deferred(menu));
        }
        wrapper
    }

    fn channel_filters(&self, cx: &mut Context<Self>) -> Div {
        div()
            .flex()
            .items_center()
            .flex_wrap()
            .gap_2()
            .mb_6()
            .child(self.menu(
                "group",
                self.group.as_deref().unwrap_or("All categories").into(),
                cx,
            ))
            .when(self.group.is_some(), |v| {
                v.child(
                    self.menu(
                        "subgroup",
                        self.subgroup
                            .as_deref()
                            .unwrap_or("All subcategories")
                            .into(),
                        cx,
                    ),
                )
            })
            .child(self.menu(
                "collection",
                COLLECTION[self.collection as usize].into(),
                cx,
            ))
            .child(self.menu("availability", GEO[self.geo].into(), cx))
            .child(self.menu("order", SORT[self.sort].into(), cx))
            .child(div().flex_1())
            .when(
                !self.snapshot.programmes.is_empty() || self.guide_grid,
                |v| {
                    v.child(
                        button(
                            "guide-mode",
                            if self.guide_grid { "Channels" } else { "Guide" },
                            false,
                        )
                        .on_click(cx.listener(|this, _, _, cx| {
                            this.guide_grid = !this.guide_grid;
                            this.guide_offset = 0;
                            this.layout_rows(true);
                            cx.notify();
                        })),
                    )
                },
            )
    }

    fn source_tools(&self, cx: &mut Context<Self>) -> Div {
        if let Some(id) = self.current_desktop_source() {
            let previous = id.to_owned();
            let next = id.to_owned();
            let offset = self.desktop_offset;
            let loaded = self.snapshot.channels.len();
            let total = self.desktop_total;
            return div()
                .px_4()
                .pt_2()
                .flex()
                .flex_col()
                .gap_2()
                .child(note(
                    "Watch or edit this source in Electron. Search and filters apply to the current page.",
                ))
                .child(
                    div()
                        .flex()
                        .gap_2()
                        .items_center()
                        .when(offset > 0, |row| {
                            row.child(
                                button("previous-electron-channels", "Previous", false).on_click(
                                    cx.listener(move |this, _, _, cx| {
                                        this.read_desktop_page(
                                            previous.clone(),
                                            offset.saturating_sub(100),
                                            cx,
                                        )
                                    }),
                                ),
                            )
                        })
                        .child(if loaded > 0 {
                            format!("{} to {} of {total} channels", offset + 1, offset + loaded)
                        } else {
                            "No channels".to_owned()
                        })
                        .when(offset + loaded < total && loaded > 0, |row| {
                            row.child(button("more-electron-channels", "Next", false).on_click(
                                cx.listener(move |this, _, _, cx| {
                                    this.read_desktop_page(next.clone(), offset + loaded, cx)
                                }),
                            ))
                        }),
                );
        }
        let Some(id) = self.snapshot.selected.clone() else {
            return div();
        };
        let refresh = id.clone();
        div()
            .flex()
            .items_center()
            .gap_2()
            .px_4()
            .pt_2()
            .pb_1()
            .child(
                div()
                    .flex_1()
                    .text_size(px(12.))
                    .text_color(theme::muted())
                    .child(format!("{} channels", self.filtered.len())),
            )
            .child(
                button("live-refresh", "Refresh", false)
                    .on_click(cx.listener(move |this, _, _, cx| this.select(refresh.clone(), cx))),
            )
            .child(
                button("edit-source", "Edit source", false)
                    .on_click(cx.listener(|this, _, _, cx| this.form(true, cx))),
            )
            .child(
                button(
                    "remove-source",
                    if self.confirming_removal {
                        "Confirm removal"
                    } else {
                        "Remove"
                    },
                    false,
                )
                .on_click(cx.listener(move |this, _, _, cx| {
                    if this.confirming_removal {
                        this.load(
                            json!({"action": "remove", "id": id}),
                            "Removing source…",
                            cx,
                        );
                    } else if !this.pending {
                        this.confirming_removal = true;
                        cx.notify();
                    }
                })),
            )
            .when(self.confirming_removal, |this| {
                this.child(
                    button("cancel-removal", "Cancel", false).on_click(cx.listener(
                        |this, _, _, cx| {
                            this.confirming_removal = false;
                            cx.notify();
                        },
                    )),
                )
            })
    }

    fn browse(&self, width: f32, cx: &mut Context<Self>) -> Div {
        let now = clock();
        let guide_start = (now / HALF_HOUR) * HALF_HOUR + self.guide_offset;
        let selected = self.snapshot.selected.is_some();
        let no_sources = self.snapshot.sources.is_empty() && self.desktop_sources.is_empty();
        let mut body =
            div()
                .flex()
                .flex_col()
                .min_h_0()
                .flex_1()
                .when(self.managing || no_sources && !self.pending, |v| {
                    v.child(
                        div()
                            .mb_4()
                            .p_4()
                            .rounded_xl()
                            .bg(theme::surface())
                            .border_1()
                            .border_color(theme::panel_border())
                            .child(
                                div()
                                    .flex()
                                    .items_center()
                                    .justify_between()
                                    .child(
                                        div()
                                            .font_weight(FontWeight::SEMIBOLD)
                                            .child("Your live TV sources"),
                                    )
                                    .child(button("add-source", "Add source", true).on_click(
                                        cx.listener(|this, _, _, cx| this.form(false, cx)),
                                    )),
                            )
                            .when(no_sources, |v| v.child(note("No live TV sources yet.")))
                            .when(!no_sources, |v| v.child(self.source_bar(cx)))
                            .when(selected && self.current_desktop_source().is_none(), |v| {
                                v.child(self.source_tools(cx))
                            }),
                    )
                })
                .when(selected, |v| v.child(self.channel_filters(cx)))
                .when(self.current_desktop_source().is_some(), |v| {
                    v.child(self.source_tools(cx))
                })
                .when_some(self.desktop_error.as_ref(), |v, msg| {
                    v.child(note(msg.clone()))
                });
        if self.pending && self.form.is_none() {
            let columns = self.columns;
            let w = ((width - (columns - 1) as f32 * 12.) / columns as f32).floor();
            body = body.child(div().flex().flex_wrap().gap_3().children((0..12).map(|_| {
                div()
                    .w(px(w))
                    .h(px(122.))
                    .rounded_xl()
                    .border_1()
                    .border_color(theme::panel_border())
                    .p_3()
                    .bg(theme::panel())
                    .child(
                        div()
                            .flex()
                            .gap_3()
                            .items_center()
                            .child(div().size_12().rounded_lg().bg(theme::surface_3()))
                            .child(div().flex_1().h_3().rounded_md().bg(theme::surface_3())),
                    )
                    .child(
                        div()
                            .mt_3()
                            .w(relative(0.75))
                            .h_3()
                            .rounded_md()
                            .bg(theme::surface_3()),
                    )
            })));
        } else if selected && self.filtered.is_empty() {
            body=body.child(div().py(px(56.)).px_6().rounded_xl().border_1().border_color(theme::panel_border()).flex().flex_col().items_center().gap_3()
                .child(self.tv_icon(48.)).child(div().text_sm().text_center().text_color(theme::muted()).child(if self.query.is_empty() && self.group.is_none() && self.geo==0 && self.collection==Collection::Channels {
                    "This source has no channels yet. It will populate after the provider's next playlist sync."}else{"No channels match that search."})));
        } else if selected {
            if self.guide_grid {
                body = body
                    .child(
                        div()
                            .flex()
                            .gap_2()
                            .items_center()
                            .mb_2()
                            .child(
                                button("earlier-guide", "Earlier", false).on_click(cx.listener(
                                    |this, _, _, cx| {
                                        this.guide_offset = (this.guide_offset - GUIDE_SPAN).max(0);
                                        cx.notify();
                                    },
                                )),
                            )
                            .child(button("guide-now", "Now", self.guide_offset == 0).on_click(
                                cx.listener(|this, _, _, cx| {
                                    this.guide_offset = 0;
                                    cx.notify();
                                }),
                            ))
                            .child(button("later-guide", "Later", false).on_click(cx.listener(
                                |this, _, _, cx| {
                                    this.guide_offset =
                                        (this.guide_offset + GUIDE_SPAN).min(22 * 60 * 60 * 1000);
                                    cx.notify();
                                },
                            ))),
                    )
                    .child(div().flex().pl(px(180.)).children((0..4).map(|n| {
                        div()
                            .flex_1()
                            .pb_2()
                            .text_xs()
                            .text_color(theme::muted())
                            .child(time_label(guide_start + n * HALF_HOUR))
                    })));
            }
            let w = ((width - (self.columns - 1) as f32 * 12.) / self.columns as f32).floor();
            let view = cx.entity().downgrade();
            body = body.child(
                list(self.scroll.clone(), move |row, _, cx| {
                    view.update(cx, |this, cx| {
                        let Some((name, range)) = this.rows.get(row) else {
                            return div().into_any_element();
                        };
                        if this.guide_grid {
                            return this
                                .guide_row(this.filtered[range.start], width, guide_start, cx)
                                .into_any_element();
                        }
                        div()
                            .pb_3()
                            .when_some(name.clone(), |v, name| {
                                v.child(
                                    div()
                                        .when(row > 0, |v| v.pt_4())
                                        .mb_3()
                                        .text_sm()
                                        .font_weight(FontWeight::SEMIBOLD)
                                        .child(name),
                                )
                            })
                            .child(
                                div().flex().gap_3().children(
                                    range
                                        .clone()
                                        .map(|pos| this.card(this.filtered[pos], w, now, cx)),
                                ),
                            )
                            .into_any_element()
                    })
                    .unwrap_or_else(|_| div().into_any_element())
                })
                .flex_1()
                .min_h_0()
                .w_full(),
            );
        }
        body
    }

    fn editor(&self, form: &SourceForm, cx: &mut Context<Self>) -> Stateful<Div> {
        let display_file = |file: &Path| {
            file.file_name()
                .unwrap_or_default()
                .to_string_lossy()
                .into_owned()
        };
        div()
            .id("live-tv-form")
            .flex_1()
            .min_h(px(0.))
            .overflow_y_scroll().restrict_scroll_axis()
            .p_4()
            .child(
                div()
                    .w_full()
                    .max_w(px(880.))
                    .mx_auto()
                    .p_4()
                    .flex()
                    .flex_col()
                    .gap_3()
                    .border_1()
                    .border_color(theme::border())
                    .bg(theme::surface())
                    .rounded_xl()
                    .child(
                        div()
                            .text_size(px(19.))
                            .font_weight(FontWeight::SEMIBOLD)
                            .child(if form.id.is_some() {
                                "Edit source"
                            } else {
                                "Add a live TV source"
                            }),
                    )
                    .when(form.id.is_some(), |this| {
                        this.child(div().text_size(px(13.)).text_color(theme::muted()).child(
                            "Leave the playlist and guide blank to keep the current addresses.",
                        ))
                    })
                    .child(div().child("Source name").child(self.name.clone()))
                    .child(
                        div()
                            .child("M3U playlist URL")
                            .child(
                                div()
                                    .flex()
                                    .gap_2()
                                    .items_center()
                                    .child(div().flex_1().child(self.playlist.clone()))
                                    .child(
                                        button("choose-playlist", "Choose M3U file", false)
                                            .on_click(cx.listener(|this, _, _, cx| {
                                                this.choose_file(false, cx)
                                            })),
                                    ),
                            )
                            .when_some(form.playlist_file.as_deref(), |this, path| {
                                this.child(
                                    div()
                                        .flex()
                                        .items_center()
                                        .gap_2()
                                        .child(display_file(path))
                                        .child(
                                            button("clear-playlist", "Clear file", false).on_click(
                                                cx.listener(|this, _, _, cx| {
                                                    if let Some(form) = &mut this.form {
                                                        form.playlist_file = None;
                                                    }
                                                    cx.notify();
                                                }),
                                            ),
                                        ),
                                )
                            }),
                    )
                    .child(
                        div()
                            .child("XMLTV guide URL (optional)")
                            .child(
                                div()
                                    .flex()
                                    .gap_2()
                                    .items_center()
                                    .child(div().flex_1().child(self.guide.clone()))
                                    .child(
                                        button("choose-guide", "Choose XMLTV file", false)
                                            .on_click(cx.listener(|this, _, _, cx| {
                                                this.choose_file(true, cx)
                                            })),
                                    ),
                            )
                            .when_some(form.guide_file.as_deref(), |this, path| {
                                this.child(
                                    div()
                                        .flex()
                                        .items_center()
                                        .gap_2()
                                        .child(display_file(path))
                                        .child(
                                            button("clear-guide", "Clear file", false).on_click(
                                                cx.listener(|this, _, _, cx| {
                                                    if let Some(form) = &mut this.form {
                                                        form.guide_file = None;
                                                    }
                                                    cx.notify();
                                                }),
                                            ),
                                        ),
                                )
                            }),
                    )
                    .when(form.id.is_some() && form.guide_file.is_none(), |this| {
                        this.child(
                            div().flex().child(
                                button("reset-guide", "Use playlist guide", form.remove_guide)
                                    .on_click(cx.listener(|this, _, _, cx| {
                                        if let Some(form) = &mut this.form {
                                            form.remove_guide = !form.remove_guide;
                                        }
                                        cx.notify();
                                    })),
                            ),
                        )
                    })
                    .child(
                        div()
                            .flex()
                            .gap_2()
                            .child(
                                button("save-source", "Save source", true)
                                    .on_click(cx.listener(|this, _, _, cx| this.save(cx))),
                            )
                            .child(
                                button("cancel-source", "Cancel", false)
                                    .on_click(cx.listener(|this, _, _, cx| this.cancel_form(cx))),
                            ),
                    ),
            )
    }
}

impl Render for LiveTv {
    fn render(&mut self, window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let (edge, width) = crate::media_shelf::frame(window.viewport_size().width.into());
        let columns = ((width + 12.) / 252.).floor().max(1.) as usize;
        if columns != self.columns {
            self.columns = columns;
            self.layout_rows(false);
        }
        if self.timer.is_none() && !self.snapshot.programmes.is_empty() {
            self.timer = Some(cx.spawn(async move |this, cx| {
                gpui::Timer::after(Duration::from_secs(60)).await;
                let _ = this.update(cx, |this, cx| {
                    this.timer = None;
                    cx.notify();
                });
            }));
        }
        div()
            .id("native-live-tv")
            .track_focus(&self.focus)
            .tab_group()
            .on_key_down(cx.listener(|this, event: &KeyDownEvent, window, cx| {
                match event.keystroke.key.as_str() {
                    "tab" if event.keystroke.modifiers.shift => window.focus_prev(),
                    "tab" => window.focus_next(),
                    "escape" if this.open_filter.take().is_some() => cx.notify(),
                    "escape" if this.form.is_some() => this.cancel_form(cx),
                    "escape" if this.schedule.take().is_some() => cx.notify(),
                    "escape" if this.managing => {
                        this.managing = false;
                        cx.notify();
                    }
                    "escape" => cx.emit(LiveTvAction::Back),
                    _ => return,
                }
                cx.stop_propagation();
            }))
            .size_full()
            .flex()
            .flex_col()
            .px(px(edge))
            .pt_6()
            .pb_4()
            .bg(theme::bg())
            .text_color(theme::text())
            .text_size(px(14.))
            .child(self.toolbar(cx))
            .when(!self.notice.is_empty(), |this| {
                this.child(note(self.notice.clone()))
            })
            .when_some(self.form.as_ref(), |this, form| {
                this.child(self.editor(form, cx))
            })
            .when(self.form.is_none(), |this| {
                if let Some(id) = &self.schedule {
                    this.child(self.schedule_page(id, cx))
                } else {
                    this.child(self.browse(width, cx))
                }
            })
    }
}

fn clock() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as i64
}

fn note(label: impl Into<SharedString>) -> Div {
    div()
        .px_4()
        .py_2()
        .text_color(theme::muted())
        .child(label.into())
}

fn button(
    id: impl Into<ElementId>,
    label: impl Into<SharedString>,
    selected: bool,
) -> Stateful<Div> {
    div()
        .id(id)
        .tab_index(0)
        .h(px(32.))
        .px_3()
        .flex_shrink_0()
        .flex()
        .items_center()
        .rounded_full()
        .border_1()
        .border_color(theme::border())
        .cursor_pointer()
        .text_sm()
        .text_color(if selected {
            theme::accent_foreground()
        } else {
            theme::text()
        })
        .bg(if selected {
            theme::accent()
        } else {
            theme::surface_2()
        })
        .hover(|style| style.bg(theme::active_bg()).text_color(theme::text()))
        .focus(|style| style.border_color(theme::accent()))
        .active(|s| s.opacity(0.8))
        .child(div().min_w_0().truncate().child(label.into()))
}

fn run(mut request: Value, scope: &str) -> Result<Snapshot, String> {
    request["scope"] = scope.into();
    let invoke = || -> anyhow::Result<Snapshot> {
        let mut child = sidecar::command("live-tv.mjs")?
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .spawn()?;
        if let Some(mut input) = child.stdin.take() {
            serde_json::to_writer(&mut input, &request)?;
            input.flush()?;
        }
        let output = child.wait_with_output()?;
        anyhow::ensure!(output.status.success(), "Live TV helper failed.");
        Ok(serde_json::from_slice(&output.stdout)?)
    };
    let mut snapshot = invoke().map_err(|_| "Could not start the live TV helper.".to_owned())?;
    match snapshot.error.take() {
        Some(error) => Err(error),
        None => Ok(snapshot),
    }
}

const COLLECTION: [&str; 3] = ["All channels", "Favorites", "Recently watched"];
const GEO: [&str; 3] = ["All channels", "Hide geo-blocked", "Only geo-blocked"];
const SORT: [&str; 3] = ["Categories", "A–Z", "Z–A"];

fn categories(s: &str) -> impl Iterator<Item = &str> {
    s.split(';').map(str::trim).filter(|s| !s.is_empty())
}
fn category(c: &Channel) -> &str {
    categories(&c.group).next().unwrap_or("Other")
}

pub(crate) fn local_time(milliseconds: i64) -> Option<libc::tm> {
    let seconds = libc::time_t::try_from(milliseconds / 1000).ok()?;
    let mut local = std::mem::MaybeUninit::<libc::tm>::uninit();
    // Both APIs write a caller-owned tm on success.
    #[cfg(unix)]
    let ok = unsafe { !libc::localtime_r(&seconds, local.as_mut_ptr()).is_null() };
    #[cfg(windows)]
    let ok = unsafe { libc::localtime_s(local.as_mut_ptr(), &seconds) == 0 };
    ok.then(|| unsafe { local.assume_init() })
}

fn time_label(milliseconds: i64) -> String {
    local_time(milliseconds)
        .map_or_else(String::new, |t| format!("{:02}:{:02}", t.tm_hour, t.tm_min))
}

fn television_art() -> Option<Arc<RenderImage>> {
    // Electron's TelevisionPlaceholder artwork, rasterized once for all channel cards.
    const TV: &str = r##"<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 512 512">
      <g>
        <path fill="#b9bec7" d="M496.23,177.669a59.069,59.069,0,0,0-53.995-45.705c-7.887-.491-16.1-.957-24.488-1.39a97.02,97.02,0,0,0-20.341-13.054,313.879,313.879,0,0,0,19.1-33.164c6.91-2.115,13.256-6.877,18.109-13.76,5.19-7.358,7.532-14.985,6.961-22.671A27.442,27.442,0,0,0,418.5,23.043a47.4,47.4,0,0,0-8.062-.786,27.97,27.97,0,0,0-15.581,4.426,29.549,29.549,0,0,0-8.5,8.707c-5.3,8.023-7.434,17.133-6.006,25.66a29.494,29.494,0,0,0,1.168,4.632l-26.368,42.08-.52,0a102.46,102.46,0,0,0-14.568,1.05L316.85,70.892c.028-.074.054-.149.082-.223,2.036-5.632,2.419-11.777,1.168-18.787-2.318-13-9.055-19.516-14.3-22.7a27.438,27.438,0,0,0-30.878,1.823c-8.219,6.418-11.864,16.764-10,28.386.843,5.255,2.111,10.879,5.656,16.4a29.151,29.151,0,0,0,11.774,10.478,387.072,387.072,0,0,0,20.918,35.89q-4.128,2.337-8.087,5.031-2.851-.008-5.728-.007c-83.158,0-157.236,4.332-220.177,12.875A59.342,59.342,0,0,0,16.6,190.783C9.028,246.789-1.413,352.972,13.782,434.867A59.03,59.03,0,0,0,67.61,482.789c35.376,2.6,107,6.954,189.213,6.954h.009c65.506,0,125.78-2.732,179.139-8.119a59.026,59.026,0,0,0,52.1-47.105C500.028,376.157,516.984,265.182,496.23,177.669Z" />
        <path fill="#9aa0ab" d="M359.98,138.284a2.5,2.5,0,0,1-1.9-4.122,291.329,291.329,0,0,0,45.143-72.041,2.5,2.5,0,1,1,4.578,2.008,296.324,296.324,0,0,1-45.916,73.277A2.494,2.494,0,0,1,359.98,138.284Z" />
        <path fill="#9aa0ab" d="M334.323,138.263a2.494,2.494,0,0,1-1.973-.964,369.548,369.548,0,0,1-43.333-70.775,2.5,2.5,0,1,1,4.531-2.115,364.541,364.541,0,0,0,42.745,69.817,2.5,2.5,0,0,1-1.97,4.037Z" />
        <path fill="#4a4f59" d="M287.773,156.566c17.291-18.348,42-29.943,67.212-29.832s50.433,12.461,64.648,34.138C376.684,172.951,331.112,163.2,287.773,156.566Z" />
        <path fill="#7e8592" d="M35.406,193.326c-6.922,51.161-17.888,157.679-2.97,238.082A40.061,40.061,0,0,0,69,463.868c63.82,4.685,221.217,13.4,365.067-1.12a40.3,40.3,0,0,0,35.422-32.036c10.6-51.766,28.554-163.184,8.281-248.666A40.378,40.378,0,0,0,441.056,150.9c-64.475-4.018-229.481-11.278-371.228,7.961A40.2,40.2,0,0,0,35.406,193.326Z" />
        <path fill="#9aa0ab" d="M333.621,229.846c5.172,71.878-2.011,134.808-8.5,173.375a50.583,50.583,0,0,1-48.077,42.044c-28.951,1.1-55.554,1.291-79.541.847-40.38-.69-73.3-3.064-97.468-5.514A50.58,50.58,0,0,1,54.6,388.577c1.493-43.915,3.713-109.765,5.15-152.508a50.607,50.607,0,0,1,44.413-48.52,933.675,933.675,0,0,1,119.484-7.144c25.641.147,47.253,1.419,64.1,2.92A50.509,50.509,0,0,1,325.4,205.732,49.869,49.869,0,0,1,333.621,229.846Z" />
        <path fill="#b9bec7" d="M291.1,274.3l-51.27,34.6,16.484,22.484-37.43,32.655,8.083,24.643-42.879,27.957,13.414,29.47c-40.38-.69-73.3-3.064-97.468-5.514A50.5,50.5,0,0,1,60.3,413.657l53.52-42.113-14.132-10.51,38.473-25.987L119.633,319.6l51.7-25.086-27.107-21.8,58.923-28.476-16.707-21.529,37.205-42.3c25.641.147,47.253,1.419,64.1,2.92A50.509,50.509,0,0,1,325.4,205.732L271.4,243.655Z" />
        <circle fill="#6b7280" cx="411.391" cy="236.187" r="41.19" />
        <ellipse fill="#b9bec7" cx="406.729" cy="328.383" rx="30.773" ry="28.809" transform="translate(-90.656 167.535) rotate(-20.996)" />
        <path fill="#4a4f59" d="M356.759,391.365a2.5,2.5,0,0,1-.013-5l80.331-.4h.013a2.5,2.5,0,0,1,.013,5l-80.332.4Z" />
        <path fill="#4a4f59" d="M436.924,413.684h-.03l-84.79-1.006a2.5,2.5,0,0,1,.029-5h.03l84.789,1.006a2.5,2.5,0,0,1-.028,5Z" />
        <path fill="#4a4f59" d="M355.434,434.48q-3.288,0-6.568-.023a2.5,2.5,0,0,1,.018-5h.017c28.742.2,57.828-.925,86.463-3.348a2.5,2.5,0,0,1,.422,4.982C409.18,433.342,382.18,434.48,355.434,434.48Z" />
        <path fill="#4a4f59" d="M415.354,41.752c-3.422-.576-7.219-1.081-10.124.818a11.088,11.088,0,0,0-3.043,3.278c-2.344,3.55-3.827,7.87-3.125,12.066s3.98,8.1,8.2,8.637c4.768.609,9.08-2.962,11.85-6.889,2.141-3.036,3.82-6.626,3.545-10.33A8.416,8.416,0,0,0,415.354,41.752Z" />
        <path fill="#4a4f59" d="M281.654,56.391c.51,3.183,1.147,6.442,2.889,9.155s4.848,4.783,8.048,4.392c3.016-.368,5.465-2.864,6.5-5.721a17.517,17.517,0,0,0,.333-9c-.677-3.8-2.159-7.8-5.458-9.8a8.476,8.476,0,0,0-9.367.552C281.977,48.01,280.9,51.722,281.654,56.391Z" />
      </g>
    </svg>"##;
    let tree = resvg::usvg::Tree::from_str(TV, &Default::default()).ok()?;
    let mut pixels = resvg::tiny_skia::Pixmap::new(144, 144)?;
    resvg::render(
        &tree,
        resvg::tiny_skia::Transform::from_scale(144. / 512., 144. / 512.),
        &mut pixels.as_mut(),
    );
    let mut bgra = pixels.take();
    for p in bgra.chunks_exact_mut(4) {
        p.swap(0, 2);
    }
    Some(Arc::new(RenderImage::new(vec![image::Frame::new(
        image::RgbaImage::from_raw(144, 144, bgra)?,
    )])))
}
