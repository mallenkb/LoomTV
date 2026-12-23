use crate::ui::ScrollAxisExt as _;
use crate::{Desktop, Screen, library::Library, text_field::TextField, theme};
use gpui::{
    Context, Div, ElementId, Entity, EventEmitter, FontWeight, IntoElement, KeyDownEvent, Render,
    Stateful, Subscription, Window, div, prelude::*, px, uniform_list,
};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::sync::atomic::{AtomicU64, Ordering};

static NEXT_REQUEST: AtomicU64 = AtomicU64::new(1);
const KINDS: [&str; 5] = ["intro", "recap", "outro", "credits", "preview"];

#[derive(Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Marker {
    kind: String,
    start_ms: u64,
    end_ms: u64,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Record {
    revision: u64,
    markers: Vec<Marker>,
    desktop_markers: Option<Vec<Marker>>,
}

pub enum Action {
    Back,
    Request(Value),
}
#[derive(Clone, Copy, PartialEq, Eq)]
pub(crate) enum Scope {
    Title,
    Season,
    Episode,
}

pub(crate) struct Choice {
    pub(crate) label: String,
    pub(crate) id: String,
}

pub struct Editor {
    title: String,
    media_id: String,
    library: Entity<Library>,
    filter: Entity<TextField>,
    _filter_changes: Subscription,
    menu: Option<Scope>,
    choices: Vec<Choice>,
    saving: bool,
    pub request: u64,
    revision: Option<u64>,
    rows: Vec<Marker>,
    desktop_markers: Vec<Marker>,
    start: Entity<TextField>,
    end: Entity<TextField>,
    kind: String,
    editing: Option<usize>,
    pending: bool,
    dirty: bool,
    notice: String,
}

fn timestamp(ms: u64) -> String {
    format!("{}:{:02}.{:03}", ms / 60_000, ms / 1_000 % 60, ms % 1_000)
}

fn milliseconds(input: &str) -> Option<u64> {
    let mut parts = input.trim().split(':').peekable();
    let mut seconds = 0u64;
    let mut count = 0;
    while let Some(part) = parts.next() {
        count += 1;
        if count > 3 {
            return None;
        }
        let (whole, fraction) = part.split_once('.').unwrap_or((part, ""));
        if whole.is_empty() || !whole.bytes().all(|c| c.is_ascii_digit()) {
            return None;
        }
        let value = whole.parse().ok()?;
        if count > 1 && value >= 60 {
            return None;
        }
        seconds = seconds.checked_mul(60)?.checked_add(value)?;
        if parts.peek().is_none() {
            if fraction.len() > 3 || !fraction.bytes().all(|c| c.is_ascii_digit()) {
                return None;
            }
            let ms = if fraction.is_empty() {
                0
            } else {
                fraction.parse::<u64>().ok()? * 10u64.pow(3 - fraction.len() as u32)
            };
            return seconds
                .checked_mul(1000)?
                .checked_add(ms)
                .filter(|v| *v <= 9_007_199_254_740_991);
        }
        if part.contains('.') {
            return None;
        }
    }
    None
}

impl EventEmitter<Action> for Editor {}
impl Editor {
    fn new(
        library: Entity<Library>,
        media_id: String,
        title: String,
        cx: &mut Context<Self>,
    ) -> Self {
        let filter =
            cx.new(|cx| TextField::new("", "Filter markers by type, source, or state", cx));
        let changes = cx.observe(&filter, |_, _, cx| cx.notify());
        Self {
            library,
            filter,
            _filter_changes: changes,
            menu: None,
            choices: Vec::new(),
            saving: false,
            title,
            media_id,
            request: 0,
            revision: None,
            rows: Vec::new(),
            desktop_markers: Vec::new(),
            start: cx.new(|cx| TextField::new("0", "Start seconds", cx)),
            end: cx.new(|cx| TextField::new("90", "End seconds", cx)),
            kind: "intro".into(),
            editing: None,
            pending: false,
            dirty: false,
            notice: String::new(),
        }
    }
    fn dispatch(&mut self, save: bool, cx: &mut Context<Self>) {
        if self.pending || (save && (self.revision.is_none() || !self.dirty)) {
            return;
        }
        self.request = NEXT_REQUEST.fetch_add(1, Ordering::Relaxed);
        self.pending = true;
        self.saving = save;
        self.notice.clear();
        let mut detail = json!({"action":if save {"save-markers"} else {"load-markers"},"id":self.media_id,"request":self.request});
        if save {
            detail["revision"] = json!(self.revision);
            detail["markers"] = json!(&self.rows);
        }
        cx.emit(Action::Request(detail));
        cx.notify();
    }
    pub fn receive(
        &mut self,
        request: u64,
        record: Option<Record>,
        error: Option<String>,
        cx: &mut Context<Self>,
    ) {
        if request != self.request {
            return;
        }
        self.pending = false;
        if let Some(record) = record {
            self.notice = if self.saving {
                "Marker changes saved.".into()
            } else {
                String::new()
            };
            self.revision = Some(record.revision);
            self.rows = record.markers;
            if let Some(markers) = record.desktop_markers {
                self.desktop_markers = markers;
            }
            self.dirty = false;
            self.reset_edit(cx);
        } else {
            self.notice = error.unwrap_or_else(|| "Could not load skip markers.".into());
        }
        cx.notify();
    }
    fn reset_edit(&mut self, cx: &mut Context<Self>) {
        self.editing = None;
        self.start.update(cx, |f, cx| f.set_value("0", cx));
        self.end.update(cx, |f, cx| f.set_value("90", cx));
    }
    fn edit_row(&mut self, i: usize, cx: &mut Context<Self>) {
        if let Some(row) = self.rows.get(i) {
            self.kind = row.kind.clone();
            self.editing = Some(i);
            self.start
                .update(cx, |f, cx| f.set_value(timestamp(row.start_ms), cx));
            self.end
                .update(cx, |f, cx| f.set_value(timestamp(row.end_ms), cx));
            cx.notify();
        }
    }
    fn apply_row(&mut self, cx: &mut Context<Self>) {
        let times =
            milliseconds(self.start.read(cx).value()).zip(milliseconds(self.end.read(cx).value()));
        let Some((start_ms, end_ms)) = times.filter(|(s, e)| e > s) else {
            self.notice = "Enter a start and a later end, in seconds or m:ss.".into();
            cx.notify();
            return;
        };
        if self
            .rows
            .iter()
            .enumerate()
            .any(|(i, m)| self.editing != Some(i) && m.start_ms < end_ms && m.end_ms > start_ms)
        {
            self.notice = "This interval overlaps another marker.".into();
            cx.notify();
            return;
        }
        if self.editing.is_none() && self.rows.len() >= 128 {
            self.notice = "A title can have up to 128 skip markers.".into();
            cx.notify();
            return;
        }
        let marker = Marker {
            kind: self.kind.clone(),
            start_ms,
            end_ms,
        };
        if let Some(i) = self.editing {
            self.rows[i] = marker;
        } else {
            self.rows.push(marker);
        }
        self.rows.sort_by_key(|m| m.start_ms);
        self.reset_edit(cx);
        self.dirty = true;
        self.notice.clear();
        self.dispatch(true, cx);
    }
    fn toggle_scope(&mut self, scope: Scope, cx: &mut Context<Self>) {
        if self.menu == Some(scope) {
            self.menu = None;
        } else {
            self.choices = self.library.read(cx).marker_choices(&self.media_id, scope);
            self.menu = Some(scope);
        }
        cx.notify();
    }

    fn select(&mut self, i: usize, cx: &mut Context<Self>) {
        let Some(choice) = self.choices.get(i) else {
            return;
        };
        self.menu = None;
        if choice.id == self.media_id {
            cx.notify();
            return;
        }
        let id = choice.id.clone();
        let Some(item) = self.library.read(cx).title(&id) else {
            cx.notify();
            return;
        };
        self.title = item.title.clone();
        self.media_id = id;
        self.choices.clear();
        self.rows.clear();
        self.desktop_markers.clear();
        self.revision = None;
        self.dirty = false;
        self.reset_edit(cx);
        self.dispatch(false, cx);
    }

    fn button(
        id: impl Into<ElementId>,
        label: impl Into<gpui::SharedString>,
        enabled: bool,
        primary: bool,
        cx: &mut Context<Self>,
        action: impl Fn(&mut Self, &mut Context<Self>) + Copy + 'static,
    ) -> Stateful<Div> {
        div()
            .id(id)
            .h(px(36.))
            .px_3()
            .rounded_md()
            .flex()
            .items_center()
            .justify_center()
            .text_sm()
            .font_weight(FontWeight::MEDIUM)
            .border_1()
            .border_color(theme::border())
            .bg(if primary {
                theme::accent()
            } else {
                theme::bg()
            })
            .text_color(if primary {
                theme::accent_foreground()
            } else {
                theme::text()
            })
            .opacity(if enabled { 1. } else { 0.5 })
            .child(label.into())
            .when(enabled, |el| {
                el.focusable()
                    .tab_stop(true)
                    .cursor_pointer()
                    .hover(|s| {
                        s.bg(if primary {
                            theme::accent_alpha(0.9)
                        } else {
                            theme::surface_3()
                        })
                    })
                    .focus(|s| s.border_color(theme::accent()))
                    .active(|s| s.opacity(0.8))
                    .on_click(cx.listener(move |this, _, _, cx| action(this, cx)))
                    .on_key_down(cx.listener(move |this, e: &KeyDownEvent, _, cx| {
                        if matches!(e.keystroke.key.as_str(), "enter" | "space") {
                            action(this, cx);
                            cx.stop_propagation();
                        }
                    }))
            })
    }

    fn marker_row(&self, index: usize, m: &Marker, desktop: bool, cx: &mut Context<Self>) -> Div {
        let source = if desktop { "Electron" } else { "manual" };
        let enabled = !self.pending;
        div()
            .flex()
            .items_center()
            .gap_2()
            .rounded_md()
            .border_1()
            .border_color(theme::border())
            .px_3()
            .py_2()
            .text_xs()
            .child(
                div()
                    .w(px(95.))
                    .rounded_sm()
                    .bg(theme::bg())
                    .px_2()
                    .py_1()
                    .child(m.kind.clone()),
            )
            .child(div().flex_1().min_w_0().child(format!(
                "{} to {}",
                timestamp(m.start_ms),
                timestamp(m.end_ms)
            )))
            .child(div().text_color(theme::muted()).child(source))
            .when(!desktop, |row| {
                row.child(Self::button(
                    ("edit-marker", index),
                    "Edit",
                    enabled,
                    false,
                    cx,
                    move |this, cx| this.edit_row(index, cx),
                ))
                .child(Self::button(
                    ("delete-marker", index),
                    "Delete",
                    enabled,
                    false,
                    cx,
                    move |this, cx| {
                        if index < this.rows.len() {
                            this.rows.remove(index);
                            this.reset_edit(cx);
                            this.dirty = true;
                            this.dispatch(true, cx);
                        }
                    },
                ))
            })
    }

    fn scope_field(
        &self,
        scope: Scope,
        label: &'static str,
        value: String,
        enabled: bool,
        cx: &mut Context<Self>,
    ) -> Div {
        div()
            .flex_1()
            .min_w_0()
            .child(div().text_xs().text_color(theme::muted()).child(label))
            .child(
                Self::button(
                    label,
                    value,
                    enabled && !self.pending && !self.dirty,
                    false,
                    cx,
                    move |this, cx| this.toggle_scope(scope, cx),
                )
                .mt_1()
                .w_full()
                .justify_start()
                .truncate(),
            )
    }
}

impl Render for Editor {
    fn render(&mut self, _: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let available = self.revision.is_some() && !self.pending;
        let library = self.library.read(cx);
        let item = library.title(&self.media_id);
        let series = item
            .and_then(|i| i.series_id.as_deref())
            .and_then(|id| library.title(id));
        let group = series.map_or_else(|| self.title.clone(), |s| s.title.clone());
        let season = item.and_then(|i| i.season);
        let episode = item.and_then(|i| i.episode);
        let scope = div()
            .flex()
            .gap_3()
            .child(self.scope_field(Scope::Title, "Library title", group, true, cx))
            .child(self.scope_field(
                Scope::Season,
                "Season",
                season.map_or_else(|| "Movie".into(), |n| format!("Season {n}")),
                season.is_some(),
                cx,
            ))
            .child(self.scope_field(
                Scope::Episode,
                "Episode",
                episode.map_or_else(|| "Feature".into(), |n| format!("Episode {n}")),
                episode.is_some(),
                cx,
            ));
        let query = self.filter.read(cx).value().trim().to_lowercase();
        let matches = |m: &Marker, source: &str| {
            query.is_empty()
                || m.kind.contains(&query)
                || source.contains(&query)
                || "active".contains(&query)
        };
        let mut list = div()
            .id("marker-rows")
            .max_h(px(520.))
            .overflow_y_scroll().restrict_scroll_axis()
            .flex()
            .flex_col()
            .gap_2();
        let mut count = 0;
        for (is_desktop, rows) in [(false, &self.rows), (true, &self.desktop_markers)] {
            for (index, marker) in rows
                .iter()
                .enumerate()
                .filter(|(_, m)| matches(m, if is_desktop { "electron" } else { "manual" }))
            {
                list = list.child(self.marker_row(index, marker, is_desktop, cx));
                count += 1;
            }
        }
        let picking = self.menu.is_some();
        div()
            .id("marker-editor")
            .size_full()
            .min_h_0()
            .overflow_y_scroll().restrict_scroll_axis()
            .bg(theme::bg())
            .text_color(theme::text())
            .on_key_down(cx.listener(|this, e: &KeyDownEvent, window, cx| {
                match e.keystroke.key.as_str() {
                    "tab" => {
                        if e.keystroke.modifiers.shift {
                            window.focus_prev()
                        } else {
                            window.focus_next()
                        };
                        cx.stop_propagation();
                    }
                    "escape" if this.menu.is_some() => {
                        this.menu = None;
                        cx.notify();
                        cx.stop_propagation();
                    }
                    _ => (),
                }
            }))
            .child(
                div()
                    .w_full()
                    .max_w(px(1056.))
                    .mx_auto()
                    .p_6()
                    .flex()
                    .flex_col()
                    .gap_5()
                    .child(
                        div()
                            .flex()
                            .items_center()
                            .justify_between()
                            .child(
                                div()
                                    .text_xl()
                                    .font_weight(FontWeight::SEMIBOLD)
                                    .child("Skip timestamps"),
                            )
                            .child(Self::button(
                                "marker-back",
                                if self.dirty {
                                    "Discard and close"
                                } else {
                                    "Back"
                                },
                                !self.pending,
                                false,
                                cx,
                                |_, cx| cx.emit(Action::Back),
                            )),
                    )
                    .when(!self.notice.is_empty(), |v| {
                        v.child(
                            div()
                                .rounded_lg()
                                .p_3()
                                .bg(theme::surface_2())
                                .text_sm()
                                .text_color(if self.dirty || self.revision.is_none() {
                                    theme::error()
                                } else {
                                    theme::muted()
                                })
                                .child(self.notice.clone()),
                        )
                    })
                    .child(
                        div()
                            .rounded_lg()
                            .bg(theme::surface_2())
                            .p_4()
                            .child(scope)
                            .when(picking, |el| {
                                el.child(
                                    uniform_list(
                                        "marker-scope-options",
                                        self.choices.len(),
                                        cx.processor(
                                            |this, range: std::ops::Range<usize>, _, cx| {
                                                range
                                                    .filter_map(|i| {
                                                        this.choices.get(i).map(|c| {
                                                            Self::button(
                                                                ("scope-option", i),
                                                                c.label.clone(),
                                                                true,
                                                                false,
                                                                cx,
                                                                move |this, cx| this.select(i, cx),
                                                            )
                                                            .justify_start()
                                                        })
                                                    })
                                                    .collect()
                                            },
                                        ),
                                    )
                                    .h(px((self.choices.len().min(5) * 36) as f32))
                                    .mt_2(),
                                )
                            }),
                    )
                    .when(self.revision.is_some(), |page| {
                        page.child(
                            div()
                                .rounded_lg()
                                .bg(theme::surface_2())
                                .p_4()
                                .child(
                                    div()
                                        .flex()
                                        .justify_between()
                                        .items_center()
                                        .child(
                                            div().text_sm().font_weight(FontWeight::MEDIUM).child(
                                                if self.editing.is_some() {
                                                    "Edit manual marker"
                                                } else {
                                                    "Add manual marker"
                                                },
                                            ),
                                        )
                                        .when(self.editing.is_some(), |el| {
                                            el.child(Self::button(
                                                "new-marker",
                                                "Add new instead",
                                                available,
                                                false,
                                                cx,
                                                |this, cx| {
                                                    this.reset_edit(cx);
                                                    cx.notify();
                                                },
                                            ))
                                        }),
                                )
                                .child(div().mt_3().flex().flex_wrap().gap_2().children(KINDS.map(
                                    |kind| {
                                        Self::button(
                                            kind,
                                            kind,
                                            available,
                                            self.kind == kind,
                                            cx,
                                            move |this, cx| {
                                                this.kind = kind.into();
                                                cx.notify();
                                            },
                                        )
                                    },
                                )))
                                .child(
                                    div()
                                        .mt_3()
                                        .flex()
                                        .flex_wrap()
                                        .items_end()
                                        .gap_2()
                                        .child(
                                            div()
                                                .w(px(150.))
                                                .child(
                                                    div()
                                                        .text_xs()
                                                        .text_color(theme::muted())
                                                        .child("Start seconds"),
                                                )
                                                .child(self.start.clone()),
                                        )
                                        .child(
                                            div()
                                                .w(px(150.))
                                                .child(
                                                    div()
                                                        .text_xs()
                                                        .text_color(theme::muted())
                                                        .child("End seconds"),
                                                )
                                                .child(self.end.clone()),
                                        )
                                        .child(Self::button(
                                            "apply-marker",
                                            "Save marker",
                                            available && !self.dirty,
                                            true,
                                            cx,
                                            Self::apply_row,
                                        )),
                                ),
                        )
                    })
                    .child(self.filter.clone())
                    .when(
                        count == 0 && !self.pending && self.revision.is_some(),
                        |v| {
                            v.child(
                                div()
                                    .py_8()
                                    .text_center()
                                    .text_sm()
                                    .text_color(theme::muted())
                                    .child(if query.is_empty() {
                                        "No markers for this title, season, and episode yet."
                                    } else {
                                        "No matching markers."
                                    }),
                            )
                        },
                    )
                    .child(list)
                    .when(self.pending, |v| {
                        v.child(
                            div()
                                .text_sm()
                                .text_color(theme::muted())
                                .child(if self.saving {
                                    "Saving markers…"
                                } else {
                                    "Loading markers…"
                                }),
                        )
                    })
                    .child(
                        div()
                            .flex()
                            .gap_2()
                            .when(self.dirty, |v| {
                                v.child(Self::button(
                                    "retry-markers",
                                    "Retry save",
                                    available,
                                    true,
                                    cx,
                                    |this, cx| this.dispatch(true, cx),
                                ))
                            })
                            .child(Self::button(
                                "reload-markers",
                                if self.dirty {
                                    "Discard and reload"
                                } else {
                                    "Reload"
                                },
                                !self.pending,
                                false,
                                cx,
                                |this, cx| this.dispatch(false, cx),
                            )),
                    ),
            )
    }
}

impl Desktop {
    pub(super) fn open_markers(&mut self, id: &str, cx: &mut Context<Self>) {
        let Some(item) = self.library.read(cx).title(id) else {
            return;
        };
        if !item.can_edit_metadata || !self.can_manage {
            return;
        }
        let title = item.title.clone();
        let editor = cx.new(|cx| Editor::new(self.library.clone(), id.into(), title, cx));
        let events = cx.subscribe(&editor, |this, _, event: &Action, cx| match event {
            Action::Back => this.show(Screen::Library, cx),
            Action::Request(detail) => {
                if let Some(action) = detail["action"].as_str() {
                    this.send(action, detail.clone(), cx);
                }
            }
        });
        self.markers = Some((editor.clone(), events));
        self.show(Screen::Markers, cx);
        editor.update(cx, |e, cx| e.dispatch(false, cx));
    }
}
