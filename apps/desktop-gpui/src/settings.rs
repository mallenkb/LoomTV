use crate::ui::ScrollAxisExt as _;
use std::{cell::RefCell, rc::Rc, time::Duration};

use gpui::{
    Animation, AnimationExt, AnyElement, App, Context, Div, ElementId, Entity, FocusHandle,
    Focusable, FontWeight, IntoElement, KeyDownEvent, RenderOnce, Rgba, ScrollAnchor, ScrollHandle,
    SharedString, Stateful, Subscription, Window, div, prelude::*, px, svg,
};
use serde::{Deserialize, Serialize};
use serde_json::json;

use crate::{Desktop, LibraryAction, Screen, appearance, server, text_field::TextField, theme};

#[derive(Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub(crate) enum Tab {
    Profiles,
    Library,
    Network,
    Playback,
    Plugins,
    LiveTv,
    Metadata,
    Theme,
    About,
}

const TABS: [Tab; 9] = [
    Tab::Library,
    Tab::Playback,
    Tab::Metadata,
    Tab::Plugins,
    Tab::LiveTv,
    Tab::Profiles,
    Tab::Network,
    Tab::Theme,
    Tab::About,
];

impl Tab {
    fn label(self) -> &'static str {
        match self {
            Self::Library => "Library",
            Self::Playback => "Playback",
            Self::Metadata => "Metadata keys",
            Self::Plugins => "Add-ons",
            Self::LiveTv => "Live TV",
            Self::Profiles => "Profiles",
            Self::Network => "Devices and network",
            Self::Theme => "Appearance",
            Self::About => "About",
        }
    }
    fn icon(self) -> &'static str {
        match self {
            Self::Library => "folders",
            Self::Playback => "play",
            Self::Metadata => "filter",
            Self::Plugins => "discover",
            Self::LiveTv => "live",
            Self::Profiles => "profile",
            Self::Network => "shelf",
            Self::Theme => "settings",
            Self::About => "info",
        }
    }
    fn visible(self, app: &Desktop) -> bool {
        match self {
            Self::Metadata => app.can_manage,
            Self::Plugins | Self::LiveTv => app.can_discover,
            _ => true,
        }
    }
}

#[derive(Default)]
pub(crate) enum ServerStatus {
    #[default]
    Unknown,
    Checking,
    Connected(server::ServerInfo),
    Unavailable(String),
}

// SettingsLayout uses a 5% edge, an 8% row divider and a 4% row hover.
const EDGE_ALPHA: f32 = 0.05;
const HOVER_ALPHA: f32 = 0.04;

fn alpha(mut color: Rgba, value: f32) -> Rgba {
    color.a = value;
    color
}
pub(crate) fn ink() -> Rgba {
    if appearance::light() {
        appearance::light_text()
    } else {
        theme::text()
    }
}
pub(crate) fn muted_ink() -> Rgba {
    alpha(ink(), theme::muted().a)
}
pub(crate) fn edge() -> Rgba {
    alpha(ink(), EDGE_ALPHA)
}
pub(crate) fn surface() -> Rgba {
    if appearance::light() {
        theme::text()
    } else {
        theme::surface()
    }
}
pub(crate) fn control_bg() -> Rgba {
    if appearance::light() {
        alpha(ink(), HOVER_ALPHA)
    } else {
        theme::surface_2()
    }
}
pub(crate) fn outline(name: &'static str) -> gpui::Svg {
    svg()
        .path(name)
        .size(px(16.))
        .flex_shrink_0()
        .text_color(muted_ink())
}
pub(crate) fn control(
    id: impl Into<ElementId>,
    label: impl Into<SharedString>,
    selected: bool,
) -> Stateful<Div> {
    div()
        .id(id)
        .tab_index(0)
        .h(px(36.))
        .px_3()
        .gap_2()
        .flex_none()
        .flex()
        .items_center()
        .justify_center()
        .rounded(if appearance::classic() {
            px(8.)
        } else {
            px(999.)
        })
        .border_1()
        .border_color(edge())
        .bg(control_bg())
        .text_sm()
        .text_color(ink())
        .whitespace_nowrap()
        .cursor_pointer()
        .when(selected, |v| {
            v.bg(alpha(ink(), 0.10)).border_color(theme::accent())
        })
        .hover(|v| v.bg(alpha(ink(), 0.10)))
        .active(|v| v.bg(alpha(ink(), 0.16)))
        .focus(|v| v.border_color(theme::accent()))
        .child(label.into())
}
pub(crate) fn card() -> Div {
    div()
        .flex_none()
        .flex()
        .flex_col()
        .overflow_hidden()
        .rounded(px(12.))
        .border_1()
        .border_color(edge())
        .bg(surface())
}
pub(crate) fn stack() -> Div {
    div()
        .w_full()
        .flex()
        .flex_col()
        .gap(px(32.))
        .text_sm()
        .text_color(ink())
}
pub(crate) fn heading(title: &'static str) -> Div {
    div()
        .h(px(36.))
        .flex()
        .items_center()
        .px_1()
        .text_xs()
        .font_weight(FontWeight::SEMIBOLD)
        .text_color(muted_ink())
        .child(title)
}
pub(crate) fn group(title: &'static str, rows: impl IntoElement) -> Div {
    div()
        .flex_none()
        .flex()
        .flex_col()
        .gap_2()
        .child(heading(title))
        .child(rows)
}
pub(crate) fn row() -> Div {
    div()
        .min_h(px(60.))
        .flex_none()
        .px_4()
        .py(px(14.))
        .flex()
        .flex_wrap()
        .items_center()
        .gap_3()
        .border_b_1()
        .border_color(alpha(ink(), 0.08))
}
pub(crate) fn labels(title: impl Into<SharedString>, description: impl Into<SharedString>) -> Div {
    let description = description.into();
    div()
        .flex_1()
        .min_w_0()
        .child(
            div()
                .text_sm()
                .font_weight(FontWeight::MEDIUM)
                .child(title.into()),
        )
        .when(!description.is_empty(), |v| {
            v.child(
                div()
                    .mt(px(2.))
                    .text_xs()
                    .line_height(px(20.))
                    .text_color(muted_ink())
                    .child(description),
            )
        })
}
pub(crate) fn badge(text: impl Into<SharedString>) -> Div {
    div()
        .flex_none()
        .rounded_full()
        .bg(alpha(ink(), 0.08))
        .px_2()
        .py(px(2.))
        .text_size(px(11.))
        .font_weight(FontWeight::MEDIUM)
        .text_color(muted_ink())
        .child(text.into())
}
pub(crate) fn enter_panel(id: &'static str, content: Div) -> impl IntoElement {
    content.with_animation(
        id,
        Animation::new(Duration::from_millis(220)).with_easing(gpui::ease_in_out),
        |v, d| v.opacity(d),
    )
}
pub(crate) fn switch(id: &'static str, checked: bool) -> Stateful<Div> {
    div()
        .id(id)
        .tab_index(0)
        .cursor_pointer()
        .w(px(44.))
        .h(px(36.))
        .flex()
        .items_center()
        .rounded_full()
        .focus(|v| v.border_1().border_color(theme::accent()))
        .child(
            div()
                .w_full()
                .h(px(24.))
                .rounded_full()
                .px_1()
                .flex()
                .items_center()
                .when(checked, |v| v.justify_end())
                .bg(if checked {
                    theme::accent()
                } else {
                    alpha(ink(), 0.18)
                })
                .child(
                    div()
                        .size(px(16.))
                        .bg(theme::text())
                        .rounded_full()
                        .shadow_sm(),
                ),
        )
}

#[derive(IntoElement)]
pub(crate) struct SettingsFrame {
    page: Tab,
    detail: Option<AnyElement>,
}

impl SettingsFrame {
    pub(crate) fn detail(page: Tab, detail: impl IntoElement) -> Self {
        Self {
            page,
            detail: Some(detail.into_any_element()),
        }
    }
}
impl RenderOnce for SettingsFrame {
    fn render(self, window: &mut Window, cx: &mut App) -> impl IntoElement {
        let Some(desktop) = window.root::<Desktop>().flatten() else {
            return div().children(self.detail).into_any_element();
        };
        let session = desktop.read(cx).session_generation;
        let ui = window.use_keyed_state(("settings-navigation", session), cx, |window, cx| {
            let mut nav = Navigation::new(cx);
            if self.detail.is_some() && self.page == Tab::Library {
                nav.dialog_focus.focus(window);
            } else {
                nav.focus.focus(window);
            }
            nav.menu = self.detail.is_none() && desktop.read(cx).screen == Screen::Settings;
            let owner = window.window_handle();
            let weak = cx.weak_entity();
            nav._shortcut = Some(cx.intercept_keystrokes(move |event, w, cx| {
                let key = &event.keystroke;
                if w.window_handle() == owner
                    && key.key == "f"
                    && !key.modifiers.alt
                    && (key.modifiers.control || key.modifiers.platform)
                {
                    let _ = weak.update(cx, |s, wcx| s.open_search(w, wcx));
                    cx.stop_propagation();
                }
            }));
            nav
        });
        desktop
            .update(cx, |app, cx| {
                app.settings_frame(self.page, self.detail, ui, window, cx)
            })
            .into_any_element()
    }
}

pub(crate) struct Navigation {
    focus: FocusHandle,
    dialog_focus: FocusHandle,
    marker_picker: Option<Entity<MarkerPicker>>,
    menu: bool,
    disclosure: Option<&'static str>,
    search: Option<Search>,
    scroll: ScrollHandle,
    anchor: ScrollAnchor,
    found: Option<&'static str>,
    selection: usize,
    _shortcut: Option<Subscription>,
}
impl Navigation {
    fn new(cx: &mut Context<Self>) -> Self {
        let scroll = ScrollHandle::new();
        Self {
            focus: cx.focus_handle(),
            dialog_focus: cx.focus_handle(),
            marker_picker: None,
            menu: true,
            disclosure: None,
            search: None,
            anchor: ScrollAnchor::for_handle(scroll.clone()),
            scroll,
            found: None,
            selection: 0,
            _shortcut: None,
        }
    }
    fn target(&self) -> RowTarget {
        RowTarget {
            found: self.found,
            anchor: self.anchor.clone(),
            selection: self.selection,
        }
    }
    fn open_search(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        if self.search.is_none() {
            let field = cx.new(|cx| TextField::new("", "Search settings", cx));
            let observer = cx.observe(&field, |this, field, cx| {
                if let Some(search) = &mut this.search {
                    let value = field.read(cx).value();
                    if value != search.query {
                        search.query = value.into();
                        search.cached.take();
                        search.active = 0;
                        search.scroll.scroll_to_item(0);
                        cx.notify();
                    }
                }
            });
            self.search = Some(Search {
                field,
                _observer: observer,
                previous: window.focused(cx),
                cached: RefCell::new(None),
                query: String::new(),
                active: 0,
                scroll: ScrollHandle::new(),
            });
        }
        if let Some(search) = &self.search {
            search.field.read(cx).focus_handle(cx).focus(window);
        }
        cx.notify();
    }
    fn close_search(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let previous = self.search.take().and_then(|s| s.previous);
        previous.as_ref().unwrap_or(&self.focus).focus(window);
        cx.notify();
    }
}
pub(crate) struct RowTarget {
    found: Option<&'static str>,
    anchor: ScrollAnchor,
    selection: usize,
}
impl RowTarget {
    fn link(
        &self,
        title: &'static str,
        description: &'static str,
        label: &'static str,
        callback: impl Fn(&mut Desktop, &mut Window, &mut Context<Desktop>) + 'static,
        cx: &mut Context<Desktop>,
    ) -> AnyElement {
        self.mark(
            title,
            row()
                .child(labels(title, description))
                .child(action(title, label, cx, callback)),
        )
    }
    pub(crate) fn mark(&self, title: &'static str, element: Div) -> AnyElement {
        if self.found == Some(title) {
            element
                .id(("matched-setting", self.selection))
                .anchor_scroll(Some(self.anchor.clone()))
                .with_animation(
                    ("settings-found", self.selection),
                    Animation::new(Duration::from_millis(1800)),
                    |v, d| v.bg(theme::accent_alpha((1. - d) * 0.22)),
                )
                .into_any_element()
        } else {
            element.into_any_element()
        }
    }
}
struct SearchMatches {
    permissions: [bool; 9],
    hits: Rc<[Hit]>,
}
struct Search {
    field: Entity<TextField>,
    _observer: Subscription,
    previous: Option<FocusHandle>,
    cached: RefCell<Option<SearchMatches>>,
    query: String,
    active: usize,
    scroll: ScrollHandle,
}

#[derive(Clone, Copy)]
struct Hit {
    page: Tab,
    title: &'static str,
}
impl Hit {
    fn available(self, app: &Desktop, cx: &App) -> bool {
        self.page.visible(app)
            && match self.title {
                "Libraries" | "Quick sync" | "Full scan" | "Refresh metadata" => app.can_manage,
                "Library health" | "Refresh library" | "This profile" | "Switch profile" => {
                    !app.scope.is_empty()
                }
                "Rename files after sync" | "Rename history" | "Original file names" => {
                    app.can_organize
                }
                "Manual markers" => app.can_manage && app.library.read(cx).markers_enabled,
                "Sidebar" => app.profile_theme.is_some(),
                "Downloads" => app.can_download,
                "Sharing" => app.can_share,
                "Advanced server administration" => {
                    app.web.is_some() && (app.scope.is_empty() || app.can_administer)
                }
                "Sign in" => app.scope.is_empty(),
                _ => true,
            }
    }
}

const INDEX: &[(Tab, &str, &str)] = &[
    (
        Tab::Playback,
        "Manual markers",
        "edit timestamps intro outro credits skip title episodes",
    ),
    (
        Tab::Library,
        "Sidebar",
        "order visibility navigation reorder hide show divider",
    ),
    (
        Tab::Library,
        "Libraries",
        "folders add remove edit server nas movies tv shows anime other videos new library",
    ),
    (Tab::Library, "Quick sync", "scan folders changed files"),
    (Tab::Library, "Full scan", "rescan every folder"),
    (
        Tab::Library,
        "Refresh metadata",
        "download titles artwork posters ratings",
    ),
    (
        Tab::Library,
        "Library health",
        "missing unmatched duplicates subtitles",
    ),
    (
        Tab::Library,
        "Rename files after sync",
        "organize organisation move file organization naming review renames",
    ),
    (Tab::Library, "Rename history", "undo batch record"),
    (
        Tab::Library,
        "Original file names",
        "restore original imports",
    ),
    (Tab::Library, "Refresh library", "reload titles progress"),
    (Tab::Library, "Downloads", "offline copies leases"),
    (
        Tab::Playback,
        "Local player",
        "playback controls media file video subtitles",
    ),
    (
        Tab::Metadata,
        "Library health",
        "metadata unavailable sources missing titles",
    ),
    (
        Tab::Plugins,
        "Installed add-ons",
        "stremio plugin catalog install",
    ),
    (Tab::LiveTv, "Sources", "iptv m3u playlist channels live tv"),
    (Tab::Profiles, "This profile", "active current name"),
    (
        Tab::Profiles,
        "Switch profile",
        "everyone edit viewing limits pin",
    ),
    (Tab::Profiles, "Sign in", "account login"),
    (
        Tab::Network,
        "Sharing",
        "invite invitations downloads permissions server activity",
    ),
    (
        Tab::Network,
        "Technical details",
        "ip address port url status",
    ),
    (
        Tab::Network,
        "Watch another library",
        "connect server network",
    ),
    (
        Tab::Network,
        "Advanced server administration",
        "accounts logs backups",
    ),
    (Tab::Theme, "Appearance", "dark light mode theme"),
    (
        Tab::Theme,
        "Accent color",
        "theme palette sunbeam ember cobalt tide aurora",
    ),
    (Tab::Theme, "Home layout", "modern classic hero"),
    (Tab::Theme, "Text size", "font smaller larger accessibility"),
    (Tab::About, "Loom", "version"),
    (Tab::About, "Server viewer", "open web library"),
    (Tab::About, "License", "legal copyright mit"),
    (
        Tab::About,
        "Third-party libraries",
        "dependencies open source license credits gpui wry resvg",
    ),
    (
        Tab::About,
        "Metadata, ratings and online services",
        "providers credits attribution artwork imdb tvdb tmdb ratings",
    ),
    (
        Tab::About,
        "The Movie Database (TMDB)",
        "artwork metadata credits attribution",
    ),
];

fn results(app: &Desktop, query: &str, cx: &App) -> Vec<Hit> {
    if query.trim().is_empty() {
        return TABS
            .into_iter()
            .filter(|p| p.visible(app))
            .map(|page| Hit {
                page,
                title: page.label(),
            })
            .collect();
    }
    let query = query.to_lowercase();
    let words: Vec<_> = query
        .split(|c: char| !c.is_alphanumeric())
        .filter(|s| !s.is_empty())
        .collect();
    if words.is_empty() {
        return vec![];
    }
    let mut matches = Vec::new();
    for &(page, title, terms) in INDEX {
        let hit = Hit { page, title };
        if !hit.available(app, cx) {
            continue;
        }
        let title = title.to_lowercase();
        let tab = page.label().to_lowercase();
        let starts = |text: &str, word: &str| {
            text.split(|c: char| !c.is_alphanumeric())
                .any(|s| s.starts_with(word))
        };
        if words
            .iter()
            .all(|w| starts(&title, w) || starts(terms, w) || starts(&tab, w))
        {
            matches.push((
                std::cmp::Reverse(words.iter().filter(|w| starts(&title, w)).count()),
                hit,
            ));
        }
    }
    matches.sort_by_key(|(rank, _)| *rank);
    matches.into_iter().take(12).map(|(_, h)| h).collect()
}

impl Desktop {
    pub(crate) fn open_settings(&mut self, cx: &mut Context<Self>) {
        self.settings_menu_open = false;
        if self.screen != Screen::Settings {
            self.cancel_pending(cx);
            self.send("pause", json!({}), cx);
            self.select_settings(appearance::last_settings_tab(), cx);
            self.refresh_settings_status(cx);
        }
        cx.notify();
    }
    pub(crate) fn select_settings(&mut self, tab: Tab, cx: &mut Context<Self>) {
        self.settings_tab = if tab.visible(self) {
            tab
        } else {
            Tab::Profiles
        };
        self.show(Screen::Settings, cx);
        if self.settings_tab == Tab::Library && self.can_manage {
            self.send("folders", json!({}), cx);
        }
    }
    pub(crate) fn settings_page(&self, _: &mut Context<Self>) -> SettingsFrame {
        SettingsFrame {
            page: if self.settings_tab.visible(self) {
                self.settings_tab
            } else {
                Tab::Profiles
            },
            detail: None,
        }
    }
    fn choose(
        &mut self,
        hit: Hit,
        ui: &Entity<Navigation>,
        found: bool,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        self.select_settings(hit.page, cx);
        if let Err(e) = appearance::remember_settings_tab(self.settings_tab) {
            self.notice = e.to_string();
        }
        self.folders.collapse();
        ui.update(cx, |state, cx| {
            state.close_search(window, cx);
            state.focus.focus(window);
            state.marker_picker = None;
            state.menu = false;
            state.disclosure = None;
            state.found = found.then_some(hit.title);
            state.selection = state.selection.wrapping_add(1);
            state.scroll.set_offset(Default::default());
            if found {
                state.disclosure = Some(hit.title);
                let anchor = state.anchor.clone();
                window.on_next_frame(move |w, cx| {
                    anchor.scroll_to(w, cx);
                    w.refresh();
                });
            }
        });
        cx.notify();
    }
    fn refresh_settings_status(&mut self, cx: &mut Context<Self>) {
        self.settings_request = self.settings_request.wrapping_add(1);
        self.settings_status = ServerStatus::Checking;
        let request = self.settings_request;
        let epoch = self.connection_epoch;
        let origin = self.server.clone();
        let current_origin = origin.clone();
        let check = cx
            .background_executor()
            .spawn(async move { server::discovery_info(origin) });
        cx.spawn(async move |this, cx| {
            let result = check.await;
            let _ = this.update(cx, |this, cx| {
                if this.settings_request != request
                    || this.connection_epoch != epoch
                    || this.server != current_origin
                {
                    return;
                }
                this.settings_status = match result {
                    Ok(info) => ServerStatus::Connected(info),
                    Err(error) => ServerStatus::Unavailable(error.to_string()),
                };
                cx.notify();
            });
        })
        .detach();
        cx.notify();
    }

    pub(crate) fn window_menu(&self, cx: &mut Context<Self>) -> Stateful<Div> {
        div()
            .id("loom-window-menu")
            .relative()
            .w(px(224.))
            .p_2()
            .flex()
            .flex_col()
            .items_start()
            .gap_1()
            .rounded_xl()
            .bg(theme::panel())
            .border_1()
            .border_color(edge())
            .shadow_lg()
            .child(crate::ui::backdrop_blur(24., px(12.)))
            .when(!self.scope.is_empty(), |v| {
                v.child(
                    div()
                        .w_full()
                        .px_3()
                        .py_2()
                        .font_weight(FontWeight::SEMIBOLD)
                        .child(self.library.read(cx).profile_name().to_owned()),
                )
                .child(Self::button("Switch profile", cx, |app, _, cx| {
                    app.handle_library_action(&crate::LibraryAction::Profiles, cx)
                }))
            })
            .when(self.can_manage, |v| {
                v.child(Self::button("Quick scan", cx, |app, _, cx| {
                    app.toggle_profile_menu(cx);
                    app.send("scan", json!({"mode":"quick"}), cx);
                    cx.notify();
                }))
                .child(Self::button("Full scan", cx, |app, _, cx| {
                    app.toggle_profile_menu(cx);
                    app.send("scan", json!({"mode":"full"}), cx);
                    cx.notify();
                }))
            })
            .child(Self::button("Settings", cx, |this, _, cx| {
                this.open_settings(cx)
            }))
            .on_key_down(cx.listener(|this, event: &KeyDownEvent, window, cx| {
                match event.keystroke.key.as_str() {
                    "tab" if event.keystroke.modifiers.shift => window.focus_prev(),
                    "tab" => window.focus_next(),
                    "escape" => {
                        this.toggle_profile_menu(cx);
                    }
                    _ => return,
                }
                cx.stop_propagation();
            }))
    }
}

pub(crate) fn action(
    id: impl Into<ElementId>,
    label: &'static str,
    cx: &mut Context<Desktop>,
    callback: impl Fn(&mut Desktop, &mut Window, &mut Context<Desktop>) + 'static,
) -> Stateful<Div> {
    control(id, label, false).on_click(cx.listener(move |app, _, w, cx| callback(app, w, cx)))
}

impl Desktop {
    fn settings_rail(&self) -> f32 {
        if self.scope.is_empty() {
            0.
        } else if appearance::classic() {
            192.
        } else {
            80.
        }
    }
    fn settings_frame(
        &self,
        page: Tab,
        detail: Option<AnyElement>,
        ui: Entity<Navigation>,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> Stateful<Div> {
        let state = ui.read(cx);
        let small = window.viewport_size().width <= px(1024.);
        let menu = small && state.menu && detail.is_none();
        let inset = if small {
            px(20.)
        } else if appearance::classic() {
            px(32.)
        } else {
            (window.viewport_size().width * 0.026).clamp(px(32.), px(56.)) * 2.
        };
        let search_ui = ui.clone();
        let search_button = control("search-settings", "", false)
            .size(px(46.))
            .px_0()
            .bg(surface())
            .child(outline("search"))
            .tooltip(crate::shell::hint("Search settings (⌘F)"))
            .on_click(move |_, w, cx| search_ui.update(cx, |s, cx| s.open_search(w, cx)));
        let mut tabs = div()
            .flex_none()
            .flex()
            .items_center()
            .p_1()
            .border_1()
            .border_color(edge())
            .relative()
            .rounded(if appearance::classic() {
                px(12.)
            } else {
                px(999.)
            })
            // SettingsTabs: --loom-panel + backdrop-blur-md.
            .bg(theme::panel())
            .shadow_lg()
            .child(crate::ui::backdrop_blur(
                12.,
                if appearance::classic() { px(12.) } else { crate::ui::FULL_ROUND },
            ));
        let mut menu_list = card();
        for tab in TABS.into_iter().filter(|tab| tab.visible(self)) {
            let active = page == tab;
            let nav = ui.clone();
            let button = control(tab.label(), tab.label(), false)
                .px_4()
                .border_color(gpui::transparent_black())
                .text_color(muted_ink())
                .bg(gpui::transparent_black())
                .font_weight(FontWeight::MEDIUM)
                .when(active, |v| {
                    v.bg(ink()).text_color(surface()).hover(|v| v.bg(ink()))
                })
                .on_click(cx.listener(move |app, _, w, cx| {
                    app.choose(
                        Hit {
                            page: tab,
                            title: tab.label(),
                        },
                        &nav,
                        false,
                        w,
                        cx,
                    )
                }));
            if menu {
                menu_list =
                    menu_list.child(button.w_full().h(px(54.)).justify_start().rounded_none());
            } else {
                tabs = tabs.child(button);
            }
        }
        let nav = ui.clone();
        let focus = state.focus.clone();
        let scroll = state.scroll.clone();
        let search_open = state.search.is_some();
        let mut frame = div()
            .id("settings-page")
            .size_full()
            .min_h_0()
            .min_w_0()
            .relative()
            .flex()
            .flex_col()
            .track_focus(&focus)
            .tab_group()
            .text_color(ink())
            .on_key_down(|e: &KeyDownEvent, w, cx| {
                if e.keystroke.key == "tab" {
                    if e.keystroke.modifiers.shift {
                        w.focus_prev()
                    } else {
                        w.focus_next()
                    }
                    cx.stop_propagation();
                }
            });
        let organization = page == Tab::Library && detail.is_some();
        let (dialog, sharing) = if organization {
            (detail, None)
        } else {
            (None, detail)
        };
        let body = if menu {
            stack()
                .items_center()
                .child(crate::shell::logo(120., 32.))
                .child(div().text_2xl().font_weight(FontWeight::BOLD).child("Loom"))
                .child(menu_list.w_full())
                .into_any_element()
        } else {
            self.settings_body(page, &ui, sharing, cx)
                .into_any_element()
        };
        let mut header = div()
            .w_full()
            .max_w(px(1440.))
            .mx_auto()
            .px(inset)
            .flex()
            .gap_2()
            .items_center();
        if small {
            if !menu {
                header = header.child(
                    control("settings-menu", "‹", false)
                        .tooltip(crate::shell::hint("Back to settings"))
                        .on_click(cx.listener(move |app, _, _, cx| {
                            if app.screen != Screen::Settings {
                                app.select_settings(page, cx);
                            }
                            nav.update(cx, |s, cx| {
                                s.menu = true;
                                cx.notify();
                            });
                        })),
                );
            }
            header = header.child(
                div()
                    .flex_1()
                    .text_xl()
                    .font_weight(FontWeight::SEMIBOLD)
                    .child(if menu { "Settings" } else { page.label() }),
            );
        } else {
            header = header.child(
                div()
                    .id("settings-tabs")
                    .overflow_x_scroll().restrict_scroll_axis()
                    .min_w_0()
                    .child(tabs),
            );
        }
        frame = frame
            .child(
                div()
                    .pt(px(24.))
                    .pb(px(if small {
                        16.
                    } else if appearance::classic() {
                        18.
                    } else {
                        50.
                    }))
                    .flex_none()
                    .child(header.child(search_button)),
            )
            .child(
                div()
                    .id("settings-scroll")
                    .min_h_0()
                    .flex_1()
                    .overflow_y_scroll().restrict_scroll_axis()
                    .track_scroll(&scroll)
                    .child(
                        div()
                            .w_full()
                            .max_w(px(1440.))
                            .mx_auto()
                            .px(inset)
                            .pb(px(64.))
                            .child(body),
                    ),
            );
        if let Some(dialog) = dialog {
            let rail = self.settings_rail();
            let dialog_focus = ui.read(cx).dialog_focus.clone();
            let trap = dialog_focus.clone();
            frame = frame.child(
                div()
                    .absolute()
                    .top_0()
                    .bottom_0()
                    .right_0()
                    .left(px(-rail))
                    .flex()
                    .items_center()
                    .justify_center()
                    .child(
                        div()
                            .id("organization-scrim")
                            .absolute()
                            .inset_0()
                            .occlude()
                            .bg(alpha(theme::bg(), 0.70))
                            .on_click(cx.listener(|app, _, _, cx| {
                                if app
                                    .organization
                                    .as_ref()
                                    .is_some_and(|v| v.read(cx).can_close())
                                {
                                    app.select_settings(Tab::Library, cx);
                                }
                            })),
                    )
                    .child(
                        div()
                            .id("organization-dialog")
                            .track_focus(&dialog_focus)
                            .tab_group()
                            .occlude()
                            .w(px(720.))
                            .max_w(window.viewport_size().width - px(32.))
                            .max_h((window.viewport_size().height * 0.86).min(px(780.)))
                            .flex()
                            .flex_col()
                            .rounded(px(16.))
                            .overflow_hidden()
                            .border_1()
                            .border_color(edge())
                            .bg(surface())
                            .shadow_lg()
                            .capture_key_down(move |e, w, cx| {
                                if e.keystroke.key == "tab" {
                                    cycle_dialog_focus(&trap, e.keystroke.modifiers.shift, w, cx);
                                    cx.stop_propagation();
                                }
                            })
                            .on_key_down(cx.listener(|app, e: &KeyDownEvent, _, cx| {
                                if e.keystroke.key == "escape"
                                    && app
                                        .organization
                                        .as_ref()
                                        .is_some_and(|v| v.read(cx).can_close())
                                {
                                    app.select_settings(Tab::Library, cx);
                                    cx.stop_propagation();
                                }
                            }))
                            .child(dialog),
                    ),
            );
        }
        if search_open {
            frame = frame.child(self.palette(&ui, window, cx));
        }
        frame
    }

    fn palette(&self, ui: &Entity<Navigation>, window: &Window, cx: &mut Context<Self>) -> Div {
        let search = ui.read(cx).search.as_ref().unwrap();
        let permissions = [
            self.can_manage,
            self.can_organize,
            self.can_discover,
            self.can_download,
            self.can_share,
            self.scope.is_empty(),
            self.web.is_some() && (self.scope.is_empty() || self.can_administer),
            self.profile_theme.is_some(),
            self.library.read(cx).markers_enabled,
        ];
        let hits = {
            let mut cache = search.cached.borrow_mut();
            if cache.as_ref().is_some_and(|m| m.permissions != permissions) {
                *cache = None;
            }
            cache
                .get_or_insert_with(|| SearchMatches {
                    permissions,
                    hits: results(self, &search.query, cx).into(),
                })
                .hits
                .clone()
        };
        let searched = !search.query.trim().is_empty();
        let count = hits.len();
        let mut list = div()
            .id("settings-results")
            .min_h_0()
            .max_h((window.viewport_size().height * 0.55).min(px(380.)))
            .overflow_y_scroll().restrict_scroll_axis()
            .track_scroll(&search.scroll)
            .p(px(6.));
        let mut previous = None;
        let mut active_row = 0;
        let mut rows = Vec::new();
        for (i, hit) in hits.iter().copied().enumerate() {
            let header = if searched { hit.page.label() } else { "Pages" };
            if previous != Some(header) {
                list = list.child(
                    div()
                        .px(px(10.))
                        .pt_2()
                        .pb_1()
                        .text_size(px(11.))
                        .text_color(muted_ink())
                        .child(header),
                );
                active_row += 1;
                previous = Some(header);
            }
            rows.push(active_row);
            active_row += 1;
            let nav = ui.clone();
            let hover = ui.clone();
            let selected = i == search.active;
            let mut button = div()
                .id(("settings-result", i))
                .flex()
                .items_center()
                .h(px(36.))
                .gap(px(10.))
                .px(px(10.))
                .rounded(px(8.))
                .text_size(px(13.))
                .cursor_pointer()
                .when(selected, |v| v.bg(alpha(ink(), 0.1)))
                .child(outline(hit.page.icon()));
            if searched {
                button = button
                    .child(div().text_color(muted_ink()).child(hit.page.label()))
                    .child("›");
            }
            list = list.child(
                button
                    .child(div().flex_1().child(hit.title))
                    .when(selected, |v| v.child("↵"))
                    .on_mouse_move(move |_, _, cx| {
                        hover.update(cx, |s, cx| {
                            if let Some(search) = &mut s.search
                                && search.active != i
                            {
                                search.active = i;
                                cx.notify()
                            }
                        })
                    })
                    .on_click(
                        cx.listener(move |app, _, w, cx| app.choose(hit, &nav, searched, w, cx)),
                    ),
            );
        }
        if count == 0 {
            list = list.child(
                div()
                    .p_5()
                    .text_sm()
                    .text_center()
                    .text_color(muted_ink())
                    .child(format!("No settings match \"{}\"", search.query.trim())),
            );
        }
        let nav = ui.clone();
        let dismiss = ui.clone();
        let input = search.field.clone();
        let footer = div()
            .h(px(36.))
            .border_t_1()
            .border_color(edge())
            .px(px(14.))
            .flex()
            .items_center()
            .gap_3()
            .text_size(px(11.))
            .text_color(muted_ink())
            .child("↑ ↓  Navigate")
            .child("↵  Open")
            .child("esc  Close")
            .child(div().flex_1())
            .when(searched, |v| {
                v.child(format!(
                    "{count} result{}",
                    if count == 1 { "" } else { "s" }
                ))
            });
        div()
            .absolute()
            .top_0()
            .bottom_0()
            .right_0()
            .left(px(-self.settings_rail()))
            .flex()
            .justify_center()
            .items_start()
            .pt(window.viewport_size().height * 0.12)
            .child(
                div()
                    .id("settings-scrim")
                    .absolute()
                    .inset_0()
                    .occlude()
                    .bg(alpha(theme::bg(), 0.65))
                    .on_click(move |_, w, cx| dismiss.update(cx, |s, cx| s.close_search(w, cx))),
            )
            .child(
                div()
                    .id("settings-palette")
                    .occlude()
                    .mx_4()
                    .w(px(560.))
                    .max_w_full()
                    .overflow_hidden()
                    .rounded(px(16.))
                    .border_1()
                    .border_color(edge())
                    .shadow_lg()
                    .bg(surface())
                    .capture_key_down(cx.listener(move |app, e: &KeyDownEvent, w, cx| {
                        let state = nav.read(cx);
                        let Some(search) = &state.search else { return };
                        if search.field.read(cx).is_composing() {
                            return;
                        }
                        let active = search.active;
                        match e.keystroke.key.as_str() {
                            "up" | "down" => {
                                let next = if e.keystroke.key == "up" {
                                    active.saturating_sub(1)
                                } else {
                                    (active + 1).min(count.saturating_sub(1))
                                };
                                nav.update(cx, |s, cx| {
                                    if let Some(search) = &mut s.search {
                                        search.active = next;
                                        if let Some(i) = rows.get(next) {
                                            search.scroll.scroll_to_item(*i)
                                        }
                                        cx.notify();
                                    }
                                });
                            }
                            "enter" => {
                                if let Some(hit) = hits.get(active) {
                                    app.choose(*hit, &nav, searched, w, cx)
                                }
                            }
                            "escape" => nav.update(cx, |s, cx| s.close_search(w, cx)),
                            "tab" => search.field.read(cx).focus_handle(cx).focus(w),
                            _ => return,
                        }
                        w.prevent_default();
                        cx.stop_propagation();
                    }))
                    .child(
                        div()
                            .h(px(48.))
                            .px(px(14.))
                            .flex()
                            .items_center()
                            .gap(px(10.))
                            .border_b_1()
                            .border_color(edge())
                            .child(outline("search"))
                            .child(div().min_w_0().flex_1().child(input)),
                    )
                    .child(list)
                    .child(footer),
            )
    }

    fn settings_body(
        &self,
        tab: Tab,
        ui: &Entity<Navigation>,
        sharing: Option<AnyElement>,
        cx: &mut Context<Self>,
    ) -> Div {
        use Tab::*;
        let nav = ui.read(cx).target();
        match tab {
            Theme => self.appearance(&nav, cx),
            Library => self.library_settings(&nav, cx),
            Profiles => self.profile_settings(&nav, cx),
            Network => self.network_settings(&nav, ui, sharing, cx),
            About => self.about_settings(&nav, ui, cx),
            Playback => self.playback_settings(&nav, ui, cx),
            Metadata => stack().child(group(
                "METADATA",
                card().child(nav.link(
                    "Library health",
                    "Review missing metadata and unavailable sources.",
                    "Review",
                    Self::open_health,
                    cx,
                )),
            )),
            Plugins => stack().child(group(
                "ADD-ONS",
                card().child(nav.link(
                    "Installed add-ons",
                    "Manage add-ons and browse their catalogs.",
                    "Manage",
                    |app, _, cx| app.discover(cx),
                    cx,
                )),
            )),
            LiveTv => stack().child(group(
                "LIVE TV",
                card().child(nav.link(
                    "Sources",
                    "Manage playlists and browse channels.",
                    "Manage",
                    |app, _, cx| app.handle_library_action(&LibraryAction::LiveTv, cx),
                    cx,
                )),
            )),
        }
    }
    fn settings_status_label(&self) -> String {
        match &self.settings_status {
            ServerStatus::Unknown => "Status unavailable".into(),
            ServerStatus::Checking => "Checking status…".into(),
            ServerStatus::Connected(info) => info.version.as_ref().map_or_else(
                || info.status.to_owned(),
                |v| format!("{} · Server {v}", info.status),
            ),
            ServerStatus::Unavailable(error) => format!("Unavailable. {error}"),
        }
    }
    fn open_health(app: &mut Desktop, _: &mut Window, cx: &mut Context<Desktop>) {
        app.show(Screen::Library, cx);
        app.library.update(cx, |lib, cx| {
            lib.change_section(crate::catalog::Section::Health, cx)
        });
    }
    fn library_settings(&self, nav: &RowTarget, cx: &mut Context<Self>) -> Div {
        let mut body = stack();
        if self.can_manage {
            body = body.child(self.library_folders(nav, cx));
        }
        if !self.scope.is_empty() {
            body = body.child(group(
                "LIBRARY HEALTH",
                card().child(nav.link(
                    "Library health",
                    "Review missing metadata and unavailable sources.",
                    "Review",
                    Self::open_health,
                    cx,
                )),
            ));
        }
        let mut sync = card();
        if self.can_manage {
            sync = sync.children(self.sync_rows(nav, cx));
        }
        if self.can_organize {
            for (title, desc, label) in [
                (
                    "Rename files after sync",
                    "Review proposed file and folder names.",
                    "Review renames",
                ),
                (
                    "Rename history",
                    "Review or undo a recorded rename batch.",
                    "View history",
                ),
                (
                    "Original file names",
                    "Restore the names and locations files had when first imported.",
                    "View records",
                ),
            ] {
                sync = sync.child(nav.mark(
                    title,
                    row().child(labels(title, desc)).child(action(
                        title,
                        label,
                        cx,
                        move |app, _, cx| {
                            app.file_organization(cx);
                            if let Some(view) = &app.organization {
                                view.update(cx, |v, cx| v.show_section(title, cx));
                            }
                        },
                    )),
                ));
            }
        }
        if !self.scope.is_empty() {
            sync = sync.child(nav.link(
                "Refresh library",
                "Reload titles, artwork, and watch progress.",
                "Refresh",
                |app, _, cx| {
                    app.show(Screen::Library, cx);
                    app.handle_library_action(&LibraryAction::Refresh, cx)
                },
                cx,
            ));
        }
        if self.can_manage || self.can_organize || !self.scope.is_empty() {
            body = body.child(group("SYNC AND ORGANISE", sync));
        }
        if let Some(sidebar) = self.sidebar_settings(nav, cx) {
            body = body.child(sidebar);
        }
        if self.can_download {
            body = body.child(group(
                "DOWNLOADS",
                card().child(nav.link(
                    "Downloads",
                    "Play or remove downloaded titles.",
                    "Open",
                    |app, _, cx| app.handle_library_action(&LibraryAction::Downloads, cx),
                    cx,
                )),
            ));
        }
        if !self.can_manage && self.scope.is_empty() {
            body = body.child(group(
                "LIBRARIES",
                card().child(
                    row().child(labels("Libraries", "Sign in to view your library folders.")),
                ),
            ));
        }
        body
    }

    fn profile_settings(&self, nav: &RowTarget, cx: &mut Context<Self>) -> Div {
        if self.scope.is_empty() {
            return stack().child(group(
                "THIS PROFILE",
                card().child(nav.link(
                    "Sign in",
                    "Open this server's account screen.",
                    "Sign in",
                    |app, _, cx| {
                        app.show(
                            if app.account.is_some() {
                                Screen::Account
                            } else {
                                Screen::Viewer
                            },
                            cx,
                        )
                    },
                    cx,
                )),
            ));
        }
        stack()
            .child(group(
                "THIS PROFILE",
                card().child(
                    nav.mark(
                        "This profile",
                        row()
                            .child(outline("profile"))
                            .child(labels(self.library.read(cx).profile_name().to_owned(), ""))
                            .child(badge("Current")),
                    ),
                ),
            ))
            .child(group(
                "EVERYONE",
                card().child(nav.link(
                    "Switch profile",
                    "Choose a profile or manage its viewing limits.",
                    "Manage profiles",
                    |app, _, cx| app.handle_library_action(&LibraryAction::Profiles, cx),
                    cx,
                )),
            ))
    }

    fn network_settings(
        &self,
        nav: &RowTarget,
        ui: &Entity<Navigation>,
        sharing: Option<AnyElement>,
        cx: &mut Context<Self>,
    ) -> Div {
        let mut body = stack();
        if let Some(invitations) = sharing {
            body = body.child(invitations);
        } else if self.can_share {
            body = body.child(group(
                "SHARE THIS LIBRARY",
                card().child(nav.link(
                    "Sharing",
                    "Manage invitations and view server activity.",
                    "Manage",
                    |app, _, cx| app.sharing(cx),
                    cx,
                )),
            ));
        }
        let mut server = card().child(
            self.disclosure(
                ui,
                "Technical details",
                "Library URL and server status.",
                row()
                    .child(labels(
                        self.server.origin().ascii_serialization(),
                        self.settings_status_label(),
                    ))
                    .child(action("refresh-network", "Refresh", cx, |app, _, cx| {
                        app.refresh_settings_status(cx)
                    })),
                cx,
            ),
        );
        if self.web.is_some() && (self.scope.is_empty() || self.can_administer) {
            server = server.child(nav.link(
                "Advanced server administration",
                "Manage accounts, logs, and backups.",
                "Open",
                Self::administration,
                cx,
            ));
        }
        body.child(group("MEDIA SERVER", server)).child(group(
            "WATCH ANOTHER LIBRARY",
            card().child(nav.link(
                "Watch another library",
                "Connect to Loom on another computer.",
                "Connect",
                |app, _, cx| app.connection_settings(cx),
                cx,
            )),
        ))
    }

    fn playback_settings(
        &self,
        nav: &RowTarget,
        ui: &Entity<Navigation>,
        cx: &mut Context<Self>,
    ) -> Div {
        let mut body = stack().child(group(
            "CONTROLS",
            card().child(nav.link(
                "Local player",
                "Open a media file or change playback controls.",
                "Open player",
                |app, _, cx| {
                    app.cancel_pending(cx);
                    app.send("pause", json!({}), cx);
                    app.show(Screen::LocalPlayer, cx)
                },
                cx,
            )),
        ));
        if self.can_manage && self.library.read(cx).markers_enabled {
            let picker = ui.read(cx).marker_picker.clone();
            let nav_ui = ui.clone();
            let trigger = action(
                "choose-marker-title",
                if picker.is_some() {
                    "Close"
                } else {
                    "Choose title"
                },
                cx,
                move |app, w, cx| {
                    if nav_ui.read(cx).marker_picker.is_some() {
                        nav_ui.update(cx, |s, cx| {
                            s.marker_picker = None;
                            cx.notify()
                        });
                        return;
                    }
                    let mut titles = app.library.read(cx).download_catalog();
                    titles.retain(|(id, _)| {
                        app.library
                            .read(cx)
                            .title(id)
                            .is_some_and(|item| item.can_edit_metadata)
                    });
                    let picker = cx.new(|cx| MarkerPicker::new(titles, w, cx));
                    nav_ui.update(cx, |s, cx| {
                        s.marker_picker = Some(picker);
                        cx.notify();
                    });
                },
            );
            body = body.child(group(
                "INTRO AND OUTRO SKIPPING",
                card().child(
                    nav.mark(
                        "Manual markers",
                        div()
                            .child(
                                row()
                                    .child(labels(
                                        "Manual markers",
                                        "Set intro and outro times yourself for a title.",
                                    ))
                                    .child(trigger),
                            )
                            .children(picker),
                    ),
                ),
            ));
        }
        body
    }

    fn about_settings(
        &self,
        nav: &RowTarget,
        ui: &Entity<Navigation>,
        cx: &mut Context<Self>,
    ) -> Div {
        let version = nav.mark(
            "Loom",
            row()
                .child(crate::shell::logo(76., 22.))
                .child(div().flex_1())
                .child(badge(concat!("GPUI ", env!("CARGO_PKG_VERSION")))),
        );
        let server = row()
            .child(labels(
                self.server.origin().ascii_serialization(),
                self.settings_status_label(),
            ))
            .child(action(
                "check-status",
                "Refresh status",
                cx,
                |app, _, cx| app.refresh_settings_status(cx),
            ));
        let viewer = nav.link(
            "Server viewer",
            "Open the viewer for this library.",
            "Open",
            |app, _, cx| {
                app.cancel_pending(cx);
                app.show(Screen::Viewer, cx);
                app.send("cancel", json!({}), cx);
            },
            cx,
        );
        let tmdb = nav.link(
            "The Movie Database (TMDB)",
            "This product uses the TMDB API but is not endorsed or certified by TMDB.",
            "TMDB",
            |_, _, cx| cx.open_url("https://www.themoviedb.org/"),
            cx,
        );
        let license=self.disclosure(ui,"License","Loom-authored source code uses the MIT license.",
            div().px_4().pb_3().text_xs().line_height(px(20.)).text_color(muted_ink())
                .child("Copyright © 2026 LoomTV").child("Bundled media tools retain their own licenses. See the notices included with the desktop app."),cx);
        let mut legal = card().child(tmdb).child(license);
        for (title, credits) in [
            ("Third-party libraries", NATIVE_CREDITS),
            ("Metadata, ratings and online services", MEDIA_CREDITS),
        ] {
            let mut links = div().px_4().pb_3();
            if ui.read(cx).disclosure == Some(title) {
                for &(name, description, url) in credits {
                    links = links.child(row().px_0().child(labels(name, description)).child(
                        action(name, "Website", cx, move |_, _, cx| cx.open_url(url)),
                    ));
                }
            }
            legal = legal.child(self.disclosure(ui, title, "", links, cx));
        }
        stack()
            .child(group("VERSION", card().child(version)))
            .child(group("MEDIA SERVER", card().child(server).child(viewer)))
            .child(group("LEGAL", legal))
    }
    fn disclosure(
        &self,
        ui: &Entity<Navigation>,
        title: &'static str,
        desc: &'static str,
        body: Div,
        cx: &App,
    ) -> AnyElement {
        let open = ui.read(cx).disclosure == Some(title);
        let nav = ui.clone();
        ui.read(cx).target().mark(
            title,
            div()
                .child(
                    row()
                        .id(title)
                        .tab_index(0)
                        .cursor_pointer()
                        .hover(|s| s.bg(alpha(ink(), HOVER_ALPHA)))
                        .focus(|s| s.bg(alpha(ink(), 0.10)))
                        .child(labels(title, desc))
                        .child(if open { "⌄" } else { "›" })
                        .on_click(move |_, _, cx| {
                            nav.update(cx, |s, cx| {
                                s.disclosure = if open { None } else { Some(title) };
                                cx.notify()
                            })
                        }),
                )
                .when(open, |v| v.child(enter_panel(title, body))),
        )
    }
}

fn cycle_dialog_focus(group: &FocusHandle, back: bool, w: &mut Window, cx: &App) {
    let start = w.focused(cx);
    loop {
        if back {
            w.focus_prev()
        } else {
            w.focus_next()
        }
        let next = w.focused(cx);
        if next == start || next.is_none() || group.contains_focused(w, cx) {
            break;
        }
    }
}

struct MarkerPicker {
    titles: Vec<(String, String)>,
    matches: Vec<usize>,
    field: Entity<TextField>,
    _observer: Subscription,
    active: usize,
    scroll: gpui::UniformListScrollHandle,
}
impl MarkerPicker {
    fn new(titles: Vec<(String, String)>, w: &mut Window, cx: &mut Context<Self>) -> Self {
        let field = cx.new(|cx| TextField::new("", "Find a title", cx));
        field.read(cx).focus_handle(cx).focus(w);
        let observer = cx.observe(&field, |this, field, cx| {
            let query = field.read(cx).value().trim().to_lowercase();
            this.matches.clear();
            this.matches.extend(
                this.titles
                    .iter()
                    .enumerate()
                    .filter(|(_, (_, title))| title.to_lowercase().contains(&query))
                    .map(|(i, _)| i),
            );
            this.active = 0;
            this.scroll.scroll_to_item(0, gpui::ScrollStrategy::Top);
            cx.notify();
        });
        Self {
            matches: (0..titles.len()).collect(),
            titles,
            field,
            _observer: observer,
            active: 0,
            scroll: gpui::UniformListScrollHandle::new(),
        }
    }
    fn open(&self, index: usize, w: &mut Window, cx: &mut Context<Self>) {
        let Some(&i) = self.matches.get(index) else {
            return;
        };
        if let Some(app) = w.root::<Desktop>().flatten() {
            app.update(cx, |app, cx| {
                if app.can_manage && app.library.read(cx).markers_enabled {
                    app.open_markers(&self.titles[i].0, cx);
                }
            });
        }
    }
}
impl gpui::Render for MarkerPicker {
    fn render(&mut self, _: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let count = self.matches.len();
        let picker = cx.entity();
        div()
            .id("marker-picker")
            .p_3()
            .flex()
            .flex_col()
            .gap_2()
            .child(self.field.clone())
            .capture_key_down(cx.listener(move |this, e: &KeyDownEvent, w, cx| {
                if this.field.read(cx).is_composing() {
                    return;
                }
                match e.keystroke.key.as_str() {
                    "up" => this.active = this.active.saturating_sub(1),
                    "down" => this.active = (this.active + 1).min(count.saturating_sub(1)),
                    "enter" => {
                        this.open(this.active, w, cx);
                        cx.stop_propagation();
                        return;
                    }
                    _ => return,
                }
                this.scroll
                    .scroll_to_item(this.active, gpui::ScrollStrategy::Center);
                cx.notify();
                cx.stop_propagation();
            }))
            .when(count == 0, |v| v.child(labels("No matching titles", "")))
            .when(count > 0, |v| {
                v.child(
                    gpui::uniform_list(
                        "marker-titles",
                        count,
                        cx.processor(move |this, range: std::ops::Range<usize>, _, _| {
                            range
                                .map(|index| {
                                    let p = picker.clone();
                                    control(
                                        ("marker-title", index),
                                        this.titles[this.matches[index]].1.clone(),
                                        index == this.active,
                                    )
                                    .w_full()
                                    .justify_start()
                                    .rounded(px(8.))
                                    .on_click(
                                        move |_, w, cx| p.update(cx, |s, cx| s.open(index, w, cx)),
                                    )
                                })
                                .collect()
                        }),
                    )
                    .h(px(36. * count.min(7) as f32))
                    .track_scroll(self.scroll.clone()),
                )
            })
    }
}

const NATIVE_CREDITS: &[(&str, &str, &str)] = &[
    (
        "gpui",
        "Apache-2.0",
        "https://github.com/zed-industries/zed",
    ),
    (
        "wry",
        "Apache-2.0 OR MIT",
        "https://github.com/tauri-apps/wry",
    ),
    (
        "resvg",
        "Apache-2.0 OR MIT",
        "https://github.com/linebender/resvg",
    ),
    (
        "image",
        "MIT OR Apache-2.0",
        "https://github.com/image-rs/image",
    ),
    (
        "reqwest",
        "MIT OR Apache-2.0",
        "https://github.com/seanmonstar/reqwest",
    ),
    (
        "rustls",
        "Apache-2.0 OR ISC OR MIT",
        "https://github.com/rustls/rustls",
    ),
];

const MEDIA_CREDITS: &[(&str, &str, &str)] = &[
    (
        "TMDB",
        "Movie and TV posters, backdrops, cast data, ratings, and metadata.",
        "https://www.themoviedb.org/",
    ),
    (
        "TheTVDB",
        "TV series, season, episode, and artwork metadata.",
        "https://thetvdb.com/",
    ),
    (
        "TVmaze",
        "Keyless TV discovery, ratings, and show and episode metadata. TVmaze data is provided under CC BY-SA.",
        "https://www.tvmaze.com/api",
    ),
    (
        "Jikan / MyAnimeList",
        "Anime posters, ratings, and anime metadata.",
        "https://jikan.moe/",
    ),
    (
        "AniList",
        "Anime discovery, descriptions, artwork, and ratings.",
        "https://anilist.co/",
    ),
    (
        "OMDb API",
        "Ratings for movies and completed series, plus fallback title metadata.",
        "https://www.omdbapi.com/",
    ),
    (
        "MDBList",
        "Fills missing add-on ratings when OMDb has no score or is unavailable, including quota limits.",
        "https://mdblist.com/",
    ),
    (
        "IMDb",
        "Original source of IMDb ratings, supplied through metadata providers. IMDb names and logos belong to their respective owners.",
        "https://www.imdb.com/",
    ),
    (
        "Rotten Tomatoes",
        "Original source of Tomatometer and Popcornmeter scores, supplied through OMDb or MDBList where available. Rotten Tomatoes brands belong to their respective owners.",
        "https://www.rottentomatoes.com/help_desk/licensing",
    ),
    (
        "Metacritic",
        "Original source of Metascores, supplied through OMDb or MDBList where available. Metacritic names and logos belong to their respective owners.",
        "https://www.metacritic.com/",
    ),
    (
        "Fanart.tv",
        "Clearlogos and media-center artwork.",
        "https://fanart.tv/",
    ),
    (
        "Cinemeta / Stremio",
        "Library metadata and artwork without an API key, plus movie and TV discovery when no TMDB key is configured.",
        "https://v3-cinemeta.strem.io/",
    ),
    (
        "WatchHub / Stremio",
        "External streaming-provider links for Where to watch. Availability and access are controlled by each provider.",
        "https://github.com/Stremio/stremio-official-addons",
    ),
    (
        "OpenSubtitles v3 / Stremio",
        "Online subtitle search and downloads through Stremio’s OpenSubtitles v3 service when you use online subtitles.",
        "https://github.com/Stremio/stremio-official-addons",
    ),
    (
        "TheIntroDB",
        "Intro, recap, and credits timestamps for the skip buttons on movies and TV.",
        "https://theintrodb.org/",
    ),
    (
        "AniSkip",
        "Opening and ending timestamps for the skip buttons on anime.",
        "https://aniskip.com/",
    ),
    (
        "SkipDB",
        "Community intro and credits timestamps used as another source for the skip buttons.",
        "https://skipdb.tv/",
    ),
];
