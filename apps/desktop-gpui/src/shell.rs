use crate::ui::ScrollAxisExt as _;
use super::{Desktop, Screen, appearance, catalog::Section, rgb, theme};
use gpui::{
    Animation, AnimationExt, BoxShadow, Entity, FocusHandle, Focusable, MouseButton, RenderOnce,
    Rgba, StyledImage, point,
};
use gpui::{
    AnyElement, AnyView, App, AssetSource, Context, Div, FontWeight, IntoElement, KeyDownEvent,
    Render, SharedString, Stateful, Window, div, prelude::*, px, svg,
};
use std::borrow::Cow;
use std::time::Duration;

pub struct Icons;
macro_rules! icons {
    ($path:expr, $($name:literal),*) => {
        match $path { $($name => Some(Cow::Borrowed(include_bytes!(concat!("../assets/", $name, ".svg")).as_slice())),)* _ => None }
    }
}
impl AssetSource for Icons {
    fn load(&self, path: &str) -> anyhow::Result<Option<Cow<'static, [u8]>>> {
        let outline = match path {
            "check" => Some(
                r#"<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><path d="m4 12 5 5L20 6" fill="none" stroke="currentColor" stroke-width="3" stroke-linecap="round" stroke-linejoin="round"/></svg>"#,
            ),
            "info-circle" => Some(
                r#"<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="10"/><path d="M12 16v-4"/><path d="M12 8h.01"/></svg>"#,
            ),
            "alert-circle" => Some(
                r#"<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="10"/><line x1="12" x2="12" y1="8" y2="12"/><line x1="12" x2="12.01" y1="16" y2="16"/></svg>"#,
            ),
            "sign-out" => Some(
                r#"<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4m7 14 5-5-5-5m5 5H9"/></svg>"#,
            ),
            "scan-search" => Some(
                r#"<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M3 7V5a2 2 0 0 1 2-2h2m10 0h2a2 2 0 0 1 2 2v2m0 10v2a2 2 0 0 1-2 2h-2M7 21H5a2 2 0 0 1-2-2v-2m12-2 2 2"/><circle cx="11.5" cy="11.5" r="3.5"/></svg>"#,
            ),
            _ => None,
        };
        if let Some(svg) = outline {
            return Ok(Some(Cow::Borrowed(svg.as_bytes())));
        }
        Ok(icons!(
            path,
            "search",
            "home",
            "home-active",
            "anime",
            "anime-active",
            "tv",
            "tv-active",
            "movie",
            "movie-active",
            "list",
            "list-active",
            "discover",
            "discover-active",
            "profile",
            "settings",
            "more",
            "live",
            "shelf",
            "refresh",
            "logo-word",
            "logo-mark",
            "folders",
            "play",
            "watched",
            "info",
            "filter"
        ))
    }
    fn list(&self, _: &str) -> anyhow::Result<Vec<SharedString>> {
        Ok(Vec::new())
    }
}

pub(crate) fn icon(name: &'static str, extent: f32, color: u32) -> gpui::Svg {
    svg().path(name).size(px(extent)).text_color(rgb(color))
}
pub(crate) fn logo(width: f32, height: f32) -> Div {
    div()
        .relative()
        .w(px(width))
        .h(px(height))
        .child(
            svg()
                .path("logo-word")
                .absolute()
                .size_full()
                .text_color(rgb(0xf5f2ee)),
        )
        .child(
            svg()
                .path("logo-mark")
                .absolute()
                .size_full()
                .text_color(rgb(0xffac38)),
        )
}
// Electron's desktop panel is mixed with 35% transparent.
pub(crate) fn tint(mut color: Rgba, opacity: f32) -> Rgba {
    color.a *= opacity;
    color
}

fn shadow(y: f32, blur: f32, alpha: f32) -> BoxShadow {
    BoxShadow {
        color: gpui::black().opacity(alpha),
        offset: point(px(0.), px(y)),
        blur_radius: px(blur),
        spread_radius: px(0.),
    }
}

/// Electron's `.loom-search-surface` glass: blur(22px) saturate(130%) behind a
/// 65% panel tint, a hairline border and a soft drop shadow.
fn glass() -> Div {
    crate::ui::frosted(
        div(),
        24.,
        crate::ui::FULL_ROUND,
        tint(theme::panel(), 0.65),
        Some(theme::panel_border().into()),
    )
    .shadow(vec![shadow(16., 40., 0.28)])
}

// The classic theme can use light surfaces. Keep its existing appearance mapping.
pub(crate) fn ink() -> Rgba {
    if appearance::classic() {
        rgb(0xf5f2ee)
    } else {
        theme::text()
    }
}
pub(crate) fn surface() -> Rgba {
    if appearance::classic() {
        rgb(0x202020)
    } else {
        theme::surface()
    }
}
pub(crate) fn muted() -> Rgba {
    tint(ink(), 0.62)
}

struct Hint(&'static str);
impl Render for Hint {
    fn render(&mut self, _: &mut Window, _: &mut Context<Self>) -> impl IntoElement {
        tooltip_label(self.0)
    }
}
fn tooltip_label(label: &'static str) -> Div {
    div()
        .px_3()
        .py_2()
        .rounded_xl()
        .border_1()
        .border_color(tint(ink(), 0.08))
        .bg(if appearance::classic() {
            surface()
        } else {
            theme::surface_3()
        })
        .text_color(ink())
        .text_xs()
        .font_weight(FontWeight::MEDIUM)
        .shadow(vec![shadow(8., 24., 0.35)])
        .child(label)
}
pub(crate) fn hint(label: &'static str) -> impl Fn(&mut Window, &mut App) -> AnyView {
    move |_, cx| cx.new(|_| Hint(label)).into()
}
#[derive(Copy, Clone, PartialEq)]
enum Route {
    Section(Section),
    Search,
    Discover,
    More,
    Live,
}
impl Route {
    fn label(self) -> &'static str {
        match self {
            Self::Section(s) => s.label(),
            Self::Search => "Search library",
            Self::Discover => "Discover",
            Self::More => "Switch profile",
            Self::Live => "Live TV",
        }
    }
    fn index(self) -> usize {
        match self {
            Self::Section(s) => s as usize,
            Self::Search => 20,
            Self::Discover => 21,
            Self::More => 22,
            Self::Live => 24,
        }
    }
    fn icon(self, active: bool) -> &'static str {
        match (self, active) {
            (Self::Section(Section::Home), true) => "home-active",
            (Self::Section(Section::Home), false) => "home",
            (Self::Section(Section::Anime), true) => "anime-active",
            (Self::Section(Section::Anime), false) => "anime",
            (Self::Section(Section::Series), true) => "tv-active",
            (Self::Section(Section::Series), false) => "tv",
            (Self::Section(Section::Movies), true) => "movie-active",
            (Self::Section(Section::Movies), false) => "movie",
            (Self::Section(_), true) => "list-active",
            (Self::Section(_), false) => "list",
            (Self::Discover, true) => "discover-active",
            (Self::Discover, false) => "discover",
            (Self::Search, _) => "search",
            (Self::More, _) => "profile",
            (Self::Live, _) => "live",
        }
    }
}
impl Desktop {
    pub(crate) fn toggle_profile_menu(&mut self, cx: &mut Context<Self>) {
        self.settings_menu_open = !self.settings_menu_open;
        let web = match self.screen {
            Screen::Viewer => self.web.as_ref(),
            Screen::Administration => self.admin.as_ref(),
            _ => None,
        };
        if let Some(web) = web {
            let _ = web.set_visible(!self.settings_menu_open);
        }
        cx.notify();
    }
    fn navigate(
        &mut self,
        route: Route,
        chrome: &Entity<Chrome>,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        match route {
            Route::More => {
                let opening = !self.settings_menu_open;
                chrome.update(cx, |state, cx| {
                    if opening {
                        state.return_focus = window.focused(cx);
                        state.menu_focus.focus(window);
                    } else if let Some(handle) = state.return_focus.take() {
                        handle.focus(window);
                    }
                });
                self.toggle_profile_menu(cx);
            }
            Route::Live => self.live_tv(cx),
            Route::Discover => self.discover(cx),
            Route::Search => {
                if self.settings_menu_open {
                    self.toggle_profile_menu(cx);
                }
                chrome.update(cx, |state, _| state.filter_open = None);
                if self.scope.is_empty() {
                    return;
                }
                if let Some(palette) = &chrome.read(cx).search {
                    palette
                        .read(cx)
                        .field
                        .read(cx)
                        .focus_handle(cx)
                        .focus(window);
                    return;
                }
                if self.screen != Screen::Library {
                    self.cancel_pending(cx);
                    self.show(Screen::Library, cx);
                }
                let section = self.library.read(cx).section();
                let tabs = self.sidebar_order();
                let palette = cx.new(|cx| {
                    Palette::new(
                        self.library.clone(),
                        chrome.downgrade(),
                        section,
                        &tabs,
                        window,
                        cx,
                    )
                });
                chrome.update(cx, |state, cx| {
                    state.return_focus = window.focused(cx);
                    palette
                        .read(cx)
                        .field
                        .read(cx)
                        .focus_handle(cx)
                        .focus(window);
                    state.search = Some(palette);
                    cx.notify();
                });
            }
            Route::Section(section) => {
                chrome.update(cx, |state, _| state.filter_open = None);
                self.cancel_pending(cx);
                self.show(Screen::Library, cx);
                self.library.update(cx, |lib, cx| {
                    lib.change_section(section, cx);
                    lib.focus(window);
                });
            }
        }
    }

    fn route_button(
        &self,
        route: Route,
        region: &'static str,
        chrome: &Entity<Chrome>,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let classic = region == "classic";
        let tab = region == "category";
        let search_pill = region == "search-pill" || region == "search";
        let active = match route {
            Route::Section(s) => {
                self.screen == Screen::Library && self.library.read(cx).section() == s
            }
            Route::Discover => self.screen == Screen::Discover,
            Route::Live => self.screen == Screen::LiveTv,
            Route::More => self.settings_menu_open,
            _ => false,
        };
        let profile = route == Route::More && !self.scope.is_empty();
        let label = route.label();
        let size = if tab || search_pill {
            16.
        } else if classic {
            20.
        } else if matches!(route, Route::Discover | Route::Live) {
            28.
        } else {
            24.
        };
        // GPUI svg icons don't inherit the parent's text color; set it here.
        let ink_color = if active && tab {
            theme::bg()
        } else if active {
            ink()
        } else {
            muted()
        };
        let symbol = svg()
            .path(route.icon(active))
            .size(px(size))
            .flex_shrink_0()
            .text_color(ink_color);
        let control = if search_pill {
            glass()
        } else {
            div().rounded_full()
        };
        let id = (region, route.index());
        let mut button = control
            .id(id)
            .tab_index(0)
            .relative()
            .flex_shrink_0()
            .h(px(if tab {
                38.
            } else if classic {
                40.
            } else {
                48.
            }))
            .flex()
            .items_center()
            .justify_center()
            .cursor_pointer()
            .text_color(if active && tab {
                theme::bg()
            } else if active {
                ink()
            } else {
                muted()
            })
            .when(profile || classic, |b| b.rounded_lg())
            .when(active && !tab, |b| b.bg(tint(ink(), 0.10)))
            .when(!active, |b| {
                b.hover(|s| {
                    s.bg(if tab || search_pill {
                        theme::active_bg()
                    } else {
                        tint(ink(), 0.10)
                    })
                    .text_color(ink())
                })
            })
            .active(|s| s.opacity(0.86))
            .focus(focus_ring);
        if classic || (region == "search" && appearance::classic()) {
            button = button
                .px_3()
                .gap_3()
                .text_sm()
                .justify_start()
                .when(classic, |b| b.w_full());
        } else if tab && route != Route::Section(Section::List) {
            button = button.px_5().text_xs().font_weight(FontWeight::SEMIBOLD);
        } else {
            button = button.w(px(48.));
        }
        if !tab || route == Route::Section(Section::List) {
            if profile && let Some(avatar) = self.library.read(cx).avatar.clone() {
                let side = if classic { 24. } else { 36. };
                button = button.child(
                    div()
                        .relative()
                        .size(px(side))
                        .flex_shrink_0()
                        .child(
                            gpui::img(avatar)
                                .size_full()
                                .rounded_full()
                                .object_fit(gpui::ObjectFit::Cover),
                        )
                        .child(
                            div()
                                .absolute()
                                .inset_0()
                                .rounded_full()
                                .border_1()
                                .border_color(tint(ink(), 0.20)),
                        ),
                );
            } else {
                button = button.child(symbol);
            }
        }
        if classic || (tab && route != Route::Section(Section::List)) || region == "search" {
            let text: SharedString = if classic && profile {
                self.library.read(cx).profile_name().to_owned().into()
            } else {
                label.into()
            };
            button = button.child(div().relative().truncate().child(text));
        }
        let clicked = chrome.clone();
        let keyed = chrome.clone();
        button = button
            .on_click(cx.listener(move |this, _, w, cx| this.navigate(route, &clicked, w, cx)))
            .on_key_down(cx.listener(move |this, event: &KeyDownEvent, w, cx| {
                if matches!(event.keystroke.key.as_str(), "enter" | "space") {
                    this.navigate(route, &keyed, w, cx);
                    cx.stop_propagation();
                }
            }));
        if region == "rail" && !profile {
            RailHint {
                id: route.index(),
                label,
                button,
            }
            .into_any_element()
        } else if !classic && (!tab || route == Route::Section(Section::List)) {
            button.tooltip(hint(label)).into_any_element()
        } else {
            button.into_any_element()
        }
    }
    fn category_visible(&self, section: Section, cx: &Context<Self>) -> bool {
        if !self.auto_server {
            return true;
        }
        let kind = match section {
            Section::Movies => "movies",
            Section::Series => "tv",
            Section::Anime => "anime",
            _ => return true,
        };
        self.library
            .read(cx)
            .categories
            .as_ref()
            .is_some_and(|kinds| kinds.iter().any(|value| value == kind))
    }
    fn sidebar_visible(&self, id: &str) -> bool {
        self.profile_theme
            .as_ref()
            .is_none_or(|t| !t.hidden_sidebar_items.iter().any(|key| key == id))
    }

    fn sidebar_order(&self) -> Vec<&str> {
        const DEFAULT: [&str; 6] = ["anime", "tv", "movies", "discover", "my-list", "divider"];
        let mut order: Vec<&str> = Vec::new();
        if let Some(theme) = &self.profile_theme {
            for key in &theme.sidebar_order {
                if DEFAULT.contains(&key.as_str()) && !order.contains(&key.as_str()) {
                    order.push(key.as_str());
                }
            }
        }
        for (i, key) in DEFAULT.iter().copied().enumerate() {
            if !order.contains(&key) {
                let next = DEFAULT[i + 1..]
                    .iter()
                    .find_map(|later| order.iter().position(|id| id == later));
                order.insert(next.unwrap_or(order.len()), key);
            }
        }
        order
    }
    fn navigation(&self, chrome: &Entity<Chrome>, cx: &mut Context<Self>) -> Div {
        let classic = appearance::classic();
        let region = if classic { "classic" } else { "rail" };
        let mut links = div()
            .id("desktop-nav-links")
            .min_h_0()
            .flex_1()
            .overflow_y_scroll().restrict_scroll_axis()
            .flex()
            .flex_col()
            .items_center()
            .gap_3();
        if classic {
            links = links.gap_1();
        }
        if !classic {
            links = links.child(self.route_button(Route::Search, region, chrome, cx));
        }
        links = links.child(self.route_button(Route::Section(Section::Home), region, chrome, cx));
        for key in self.sidebar_order() {
            if !self.sidebar_visible(key) {
                continue;
            }
            let route = match key {
                "anime" => Route::Section(Section::Anime),
                "tv" => Route::Section(Section::Series),
                "movies" => Route::Section(Section::Movies),
                "my-list" => Route::Section(Section::List),
                "discover" if self.can_discover => Route::Discover,
                "divider" => {
                    links = links.child(
                        div()
                            .flex_shrink_0()
                            .my_1()
                            .w(px(32.))
                            .h(px(1.))
                            .bg(tint(ink(), 0.22)),
                    );
                    continue;
                }
                _ => continue,
            };
            if let Route::Section(s) = route
                && !self.category_visible(s, cx)
            {
                continue;
            }
            links = links.child(self.route_button(route, region, chrome, cx));
        }
        if self.can_discover
            && !self.desktop_sources.live_sources.is_empty()
            && self.sidebar_visible("live")
        {
            links = links.child(self.route_button(Route::Live, region, chrome, cx));
        }
        let logo = logo(114.7, 32.).mb_4();
        div()
            .w(px(if classic { 192. } else { 80. }))
            .pt(px(44.))
            .pb_5()
            .flex_shrink_0()
            .flex()
            .flex_col()
            .items_center()
            .when(classic, |v| v.px_3().child(logo))
            .child(links)
            .child(self.route_button(Route::More, region, chrome, cx))
    }
    fn category_bar(&self, chrome: &Entity<Chrome>, cx: &mut Context<Self>) -> Div {
        let sections = std::iter::once(Section::Home)
            .chain(
                self.sidebar_order()
                    .into_iter()
                    .filter_map(|key| match key {
                        "anime" => Some(Section::Anime),
                        "tv" => Some(Section::Series),
                        "movies" => Some(Section::Movies),
                        "my-list" => Some(Section::List),
                        _ => None,
                    }),
            )
            .filter(|&s| self.category_visible(s, cx))
            .collect::<Vec<_>>();
        let active = sections
            .iter()
            .position(|&s| s == self.library.read(cx).section());
        let buttons = sections
            .into_iter()
            .map(|s| self.route_button(Route::Section(s), "category", chrome, cx))
            .collect();
        let pill = glass().h(px(48.)).p_1().child(SelectionStrip {
            id: "categories",
            active,
            buttons,
            gap: 0.,
        });
        div()
            .w_full()
            .flex()
            .justify_center()
            .items_center()
            .gap_3()
            .child(pill)
            .child(self.route_button(Route::Search, "search-pill", chrome, cx))
    }

    pub fn desktop_shell(&self, content: AnyElement, cx: &mut Context<Self>) -> impl IntoElement {
        ShellFrame {
            desktop: cx.entity(),
            content,
        }
    }

    fn render_shell(
        &self,
        content: AnyElement,
        chrome: &Entity<Chrome>,
        end: gpui::Pixels,
        cx: &mut Context<Self>,
    ) -> Div {
        let signed = !self.scope.is_empty();
        let rail = signed
            && !matches!(
                self.screen,
                Screen::Setup | Screen::Account | Screen::LocalPlayer
            );
        let categories = rail && self.screen == Screen::Library && !appearance::classic();
        let mut body = div().flex_1().min_h_0().min_w_0().flex().flex_col();
        // Notices show as Electron-style toasts, not as a line above the page.
        let notice = (!self.notice.is_empty()).then(|| self.notice.clone());
        if !rail && matches!(self.screen, Screen::Viewer | Screen::Administration) {
            body = body.pt(px(76.));
        }
        body = body.child(content);
        let mut shell = div()
            .size_full()
            .relative()
            .flex()
            // Native video sits under GPUI's layer on the player screen, so the
            // window must stay transparent there for it to show through.
            .when(self.screen != Screen::LocalPlayer, |s| {
                s.bg(if appearance::classic() {
                    rgb(0x10151b)
                } else {
                    theme::bg()
                })
            })
            .text_color(ink());
        if rail {
            shell = shell.child(self.navigation(chrome, cx));
        }
        shell = shell.child(body);
        if let Some(notice) = notice {
            use std::hash::{Hash as _, Hasher as _};
            let mut hasher = std::collections::hash_map::DefaultHasher::new();
            notice.hash(&mut hasher);
            let error = !notice.ends_with('…');
            shell = shell.child(gpui::deferred(crate::ui::toast(
                ("app-notice", hasher.finish()),
                notice.into(),
                error,
            )));
        }
        if cfg!(target_os = "macos") {
            shell = shell.child(
                div()
                    .absolute()
                    .top_0()
                    .left_0()
                    .right_0()
                    .when(rail, |v| {
                        v.left(px(if appearance::classic() { 192. } else { 80. }))
                            .right(px(80.))
                    })
                    .h(px(if rail && appearance::classic() {
                        72.
                    } else if rail {
                        40.
                    } else {
                        20.
                    }))
                    .window_control_area(gpui::WindowControlArea::Drag),
            );
        }
        if rail && appearance::classic() && self.screen == Screen::Library {
            shell = shell.child(
                div()
                    .absolute()
                    .top(px(24.))
                    .left(px(216.))
                    .child(self.route_button(Route::Search, "search", chrome, cx)),
            );
        }
        if categories {
            shell = shell.child(
                div()
                    .absolute()
                    .top(px(24.))
                    .left(px(80.) + end)
                    .right(end)
                    .flex()
                    .justify_center()
                    .child(self.category_bar(chrome, cx)),
            );
        }
        if self.screen == Screen::Library
            && self.library.read(cx).show_filters()
            && chrome.read(cx).search.is_none()
            && let Some(access) = cx.try_global::<CatalogAccess>().copied()
        {
            shell = shell.child(self.catalog_filters(chrome, access, end, cx));
        }
        // The player has its own top controls (Back, title, close), like Electron.
        if !rail && self.screen != Screen::LocalPlayer {
            shell = shell.child(
                div()
                    .absolute()
                    .top(px(20.))
                    .right(px(24.))
                    .flex()
                    .gap_2()
                    .when(
                        (self.screen != Screen::Connections || self.web.is_some())
                            && matches!(
                                self.screen,
                                Screen::LocalPlayer
                                    | Screen::Connections
                                    | Screen::Settings
                                    | Screen::Administration
                            ),
                        |v| {
                            v.child(Self::button("Back", cx, |app, _, cx| {
                                let screen = if !app.scope.is_empty() {
                                    Screen::Library
                                } else if app.setup.is_some() && !app.setup_hosted {
                                    Screen::Setup
                                } else if app.account.is_some() {
                                    Screen::Account
                                } else {
                                    Screen::Viewer
                                };
                                app.show(screen, cx);
                            }))
                        },
                    )
                    .child(self.route_button(Route::More, "guest-menu", chrome, cx)),
            );
        }
        if self.settings_menu_open {
            let state = chrome.clone();
            shell = shell
                .child(
                    div()
                        .id("profile-menu-backdrop")
                        .absolute()
                        .inset_0()
                        .occlude()
                        .on_mouse_down(
                            MouseButton::Left,
                            cx.listener(move |this, _, w, cx| {
                                this.navigate(Route::More, &state, w, cx);
                                cx.stop_propagation();
                            }),
                        ),
                )
                .child(
                    div()
                        .absolute()
                        .when(rail, |v| {
                            v.bottom(px(76.)).left(px(if appearance::classic() {
                                12.
                            } else {
                                16.
                            }))
                        })
                        .when(!rail, |v| v.top(px(72.)).right(px(24.)))
                        .child(if signed {
                            self.profile_popup(chrome, cx).into_any_element()
                        } else {
                            self.window_menu(cx).into_any_element()
                        }),
                );
        }
        let shortcut = chrome.clone();
        if rail {
            shell = shell.key_context("LoomShell").on_action(cx.listener(
                move |this, _: &crate::menus::OpenSearch, w, cx| {
                    this.navigate(Route::Search, &shortcut, w, cx);
                },
            ));
        }
        if self.screen == Screen::Library
            && let Some(search) = &chrome.read(cx).search
        {
            shell = shell.child(search.clone());
        }
        shell
    }
}

#[derive(IntoElement)]
struct ShellFrame {
    desktop: Entity<Desktop>,
    content: AnyElement,
}

struct Chrome {
    search: Option<Entity<Palette>>,
    menu_focus: FocusHandle,
    profile_stops: [FocusHandle; 5],
    filter_open: Option<Section>,
    filter_trigger: FocusHandle,
    filter_stops: [FocusHandle; 4],
    return_focus: Option<FocusHandle>,
}

impl Chrome {
    fn dismiss(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        self.search = None;
        if let Some(handle) = self.return_focus.take() {
            handle.focus(window);
        }
        cx.notify();
    }
}

impl RenderOnce for ShellFrame {
    fn render(self, window: &mut Window, cx: &mut App) -> impl IntoElement {
        let session = self.desktop.read(cx).session_generation;
        let chrome = window.use_keyed_state(("shell", session), cx, |_, cx| Chrome {
            search: None,
            menu_focus: cx.focus_handle(),
            profile_stops: std::array::from_fn(|_| cx.focus_handle().tab_stop(true)),
            filter_open: None,
            filter_trigger: cx.focus_handle().tab_stop(true),
            filter_stops: std::array::from_fn(|_| cx.focus_handle().tab_stop(true)),
            return_focus: None,
        });
        if self.desktop.read(cx).screen != Screen::Library && chrome.read(cx).search.is_some() {
            chrome.update(cx, |state, _| {
                state.search = None;
                state.return_focus = None;
            });
        }
        self.desktop.update(cx, |desktop, cx| {
            desktop.render_shell(self.content, &chrome, frame_end(window), cx)
        })
    }
}

#[derive(IntoElement)]
struct RailHint {
    id: usize,
    label: &'static str,
    button: Stateful<Div>,
}

#[derive(Default)]
struct HintState {
    timer: Option<gpui::Task<()>>,
    visible: bool,
    keyboard: bool,
}

impl RenderOnce for RailHint {
    fn render(self, window: &mut Window, cx: &mut App) -> impl IntoElement {
        let state = window.use_keyed_state(("rail-hint", self.id), cx, |_, _| HintState::default());
        let handle = window.use_keyed_state(("rail-focus", self.id), cx, |w, cx| {
            let focus = cx.focus_handle().tab_stop(true);
            let on_focus = state.clone();
            cx.on_focus(&focus, w, move |_, _, cx| {
                on_focus.update(cx, |s, cx| {
                    s.keyboard = true;
                    cx.notify();
                })
            })
            .detach();
            let on_blur = state.clone();
            cx.on_blur(&focus, w, move |_, _, cx| {
                on_blur.update(cx, |s, cx| {
                    s.keyboard = false;
                    cx.notify();
                })
            })
            .detach();
            focus
        });
        let clicked = state.clone();
        let scrolled = state.clone();
        let visible = state.read(cx).visible || state.read(cx).keyboard;
        let button = self
            .button
            .track_focus(handle.read(cx))
            .on_mouse_down(MouseButton::Left, move |_, _, cx| {
                clicked.update(cx, |s, cx| {
                    *s = HintState::default();
                    cx.notify();
                })
            })
            .on_scroll_wheel(move |_, _, cx| {
                scrolled.update(cx, |s, cx| {
                    *s = HintState::default();
                    cx.notify();
                })
            })
            .on_hover(move |inside, _, cx| {
                state.update(cx, |s, cx| {
                    s.timer = None;
                    s.visible = false;
                    if *inside {
                        s.timer = Some(cx.spawn(async |this, cx| {
                            gpui::Timer::after(Duration::from_millis(150)).await;
                            let _ = this.update(cx, |s, cx| {
                                s.visible = true;
                                cx.notify();
                            });
                        }));
                    }
                    cx.notify();
                })
            });
        div()
            .relative()
            .flex_shrink_0()
            .child(button)
            .when(visible, |v| {
                v.child(
                    gpui::deferred(
                        div()
                            .absolute()
                            .top(px(7.))
                            .left(px(56.))
                            .whitespace_nowrap()
                            .child(tooltip_label(self.label)),
                    )
                    .with_priority(1),
                )
            })
    }
}

impl Desktop {
    fn profile_popup(&self, chrome: &Entity<Chrome>, cx: &mut Context<Self>) -> Stateful<Div> {
        let stops = chrome.read(cx).profile_stops.clone();
        let cmd = |index: usize,
                   label: &'static str,
                   glyph: &'static str,
                   action: fn(&mut Desktop, &mut Context<Desktop>)| {
            div()
                .id(label)
                .track_focus(&stops[index])
                .w_full()
                .h(px(40.))
                .flex()
                .items_center()
                .gap(px(10.))
                .px(px(10.))
                .rounded_lg()
                .cursor_pointer()
                .text_sm()
                .font_weight(FontWeight::MEDIUM)
                .text_color(muted())
                .hover(|s| s.bg(theme::active_bg()).text_color(ink()))
                .focus(focus_ring)
                .child(
                    div()
                        .size(px(32.))
                        .rounded_full()
                        .bg(tint(ink(), 0.04))
                        .flex()
                        .items_center()
                        .justify_center()
                        .child(svg().path(glyph).size(px(16.)).text_color(ink())),
                )
                .child(label)
                .on_click(cx.listener(move |app, _, _, cx| action(app, cx)))
                .on_key_down(cx.listener(move |app, event: &KeyDownEvent, _, cx| {
                    if matches!(event.keystroke.key.as_str(), "enter" | "space") {
                        action(app, cx);
                        cx.stop_propagation();
                    }
                }))
        };
        let library = self.library.read(cx);
        let switch = |app: &mut Desktop, cx: &mut Context<Desktop>| {
            app.handle_library_action(&crate::LibraryAction::Profiles, cx)
        };
        let dismiss = chrome.clone();
        let visible_stops: Vec<_> = stops
            .iter()
            .enumerate()
            .filter(|(i, _)| match i {
                1 | 2 => self.can_manage,
                4 => !self.auto_server,
                _ => true,
            })
            .map(|(_, h)| h.clone())
            .collect();
        div()
            .id("profiles-popup")
            .occlude()
            .track_focus(&chrome.read(cx).menu_focus)
            .tab_group()
            .w(px(193.92))
            .p_1()
            .relative()
            .rounded_xl()
            // Electron's account menu: --loom-panel behind backdrop-blur-xl.
            .bg(theme::panel())
            .text_color(ink())
            .shadow(vec![shadow(20., 60., 0.62)])
            .child(crate::ui::backdrop_blur(24., px(12.)))
            .flex()
            .flex_col()
            .child(
                div()
                    .h(px(48.))
                    .px(px(10.))
                    .flex()
                    .items_center()
                    .gap(px(10.))
                    .rounded_lg()
                    .bg(theme::active_bg())
                    .children(
                        library
                            .avatar
                            .clone()
                            .map(|img| gpui::img(img).size(px(32.)).rounded_full()),
                    )
                    .child(
                        div()
                            .min_w_0()
                            .flex_1()
                            .truncate()
                            .text_sm()
                            .font_weight(FontWeight::SEMIBOLD)
                            .child(library.profile_name().to_owned()),
                    )
                    .child(
                        svg()
                            .path("check")
                            .size(px(16.))
                            .text_color(theme::accent()),
                    ),
            )
            .child(div().my_2().h(px(1.)).bg(tint(ink(), 0.05)))
            .child(cmd(0, "Switch profile", "profile", switch))
            .when(self.can_manage, |v| {
                v.child(cmd(1, "Quick scan", "refresh", |app, cx| {
                    app.toggle_profile_menu(cx);
                    app.send("scan", serde_json::json!({"mode":"quick"}), cx);
                }))
                .child(cmd(2, "Full scan", "scan-search", |app, cx| {
                    app.toggle_profile_menu(cx);
                    app.send("scan", serde_json::json!({"mode":"full"}), cx);
                }))
            })
            .child(cmd(3, "Settings", "settings", |app, cx| {
                app.open_settings(cx)
            }))
            .when(!self.auto_server, |v| {
                v.child(cmd(4, "Sign out", "sign-out", |app, cx| {
                    app.cancel_pending(cx);
                    app.show(Screen::Viewer, cx);
                    if let Some(web) = &app.web
                        && let Err(error) =
                            web.evaluate_script("document.getElementById('logout')?.click()")
                    {
                        app.notice = error.to_string();
                        cx.notify();
                    }
                }))
            })
            .on_key_down(cx.listener(move |app, event: &KeyDownEvent, w, cx| {
                match event.keystroke.key.as_str() {
                    "escape" => app.navigate(Route::More, &dismiss, w, cx),
                    "up" | "down" | "tab" => cycle_focus(&visible_stops, event, w),
                    _ => return,
                }
                cx.stop_propagation();
            }))
    }
}

use crate::{Library, catalog::Title, text_field::TextField};

// The catalog owns the decoded artwork and detail routes. A host can provide
// these three operations without copying its catalog or exposing its caches.
#[derive(Clone, Copy)]
pub(crate) struct CatalogAccess {
    pub titles: fn(&Library) -> &[Title],
    pub card: fn(&Library, &Title, usize, f32, f32, &Context<Library>) -> Stateful<Div>,
    pub open: fn(&mut Library, String, &mut Window, &mut Context<Library>),
    pub includes: fn(&Library, &Title) -> bool,
    pub filter: fn(&Library) -> usize,
    pub set_filter: fn(&mut Library, usize, &mut Context<Library>),
    pub status: fn(&Library) -> &str,
}
impl gpui::Global for CatalogAccess {}

struct SearchEntry {
    id: String,
    category: Section,
    text: String,
}

struct Palette {
    library: Entity<Library>,
    chrome: gpui::WeakEntity<Chrome>,
    field: Entity<TextField>,
    _field_watch: gpui::Subscription,
    _library_watch: gpui::Subscription,
    entries: Vec<SearchEntry>,
    query: String,
    hits: Vec<usize>,
    tabs: Vec<Section>,
    tab: Section,
    cursor: usize,
    result_focus: FocusHandle,
    tab_focus: Vec<FocusHandle>,
    scroll: gpui::UniformListScrollHandle,
}

impl Palette {
    fn new(
        library: Entity<Library>,
        chrome: gpui::WeakEntity<Chrome>,
        section: Section,
        order: &[&str],
        _: &Window,
        cx: &mut Context<Self>,
    ) -> Self {
        let initial = match section {
            Section::Anime | Section::Movies | Section::Series => section,
            _ => Section::All,
        };
        let label = match section {
            Section::Anime => "Search anime",
            Section::Movies => "Search movies",
            Section::Series => "Search TV shows",
            Section::List => "Search My List",
            _ => "Search your library",
        };
        let field = cx.new(|cx| TextField::palette(label, cx));
        let field_watch = cx.observe(&field, |this, field, cx| {
            let query = field.read(cx).value().trim().to_lowercase();
            if this.query != query {
                this.query = query;
                this.filter(cx);
            }
        });
        let mut tabs = vec![Section::All];
        tabs.extend(order.iter().filter_map(|id| match *id {
            "anime" => Some(Section::Anime),
            "movies" => Some(Section::Movies),
            "tv" => Some(Section::Series),
            _ => None,
        }));
        let lib = library.read(cx);
        let access = cx.try_global::<CatalogAccess>().copied();
        let mut entries = Vec::new();
        let mut add = |item: &Title| {
            if access.is_some_and(|a| !(a.includes)(lib, item)) {
                return;
            }
            if section == Section::List
                && !item.saved
                && !item.favorite
                && !item.watched
                && !item.completed
            {
                return;
            }
            let category = if item.anime {
                Section::Anime
            } else if item.kind == "movie" {
                Section::Movies
            } else if item.kind == "series" {
                Section::Series
            } else {
                return;
            };
            if item.kind == "episode" || (initial != Section::All && initial != category) {
                return;
            }
            let text = format!(
                "{} {} {} {}",
                item.title,
                item.year.map(|v| v.to_string()).unwrap_or_default(),
                item.summary.as_deref().unwrap_or_default(),
                item.genres.join(" ")
            )
            .to_lowercase();
            entries.push(SearchEntry {
                id: item.id.clone(),
                category,
                text,
            });
        };
        if let Some(access) = cx.try_global::<CatalogAccess>() {
            for item in (access.titles)(lib) {
                add(item);
            }
        } else {
            // The public catalog lists playable IDs. Resolve episodes to their series
            // once when opening the palette, never once per keystroke.
            let mut series = std::collections::HashSet::new();
            for (id, _) in lib.download_catalog() {
                if let Some(item) = lib.title(&id) {
                    if item.kind == "episode" {
                        if let Some(id) = item.series_id.as_deref()
                            && series.insert(id)
                            && let Some(parent) = lib.title(id)
                        {
                            add(parent);
                        }
                    } else {
                        add(item);
                    }
                }
            }
        }
        let tab_focus = tabs
            .iter()
            .map(|_| cx.focus_handle().tab_stop(true))
            .collect();
        Self {
            _library_watch: cx.observe(&library, |_, _, cx| cx.notify()),
            library,
            chrome,
            field,
            _field_watch: field_watch,
            entries,
            tabs,
            tab: initial,
            query: String::new(),
            hits: Vec::new(),
            cursor: 0,
            tab_focus,
            result_focus: cx.focus_handle().tab_stop(true),
            scroll: gpui::UniformListScrollHandle::new(),
        }
    }
    fn filter(&mut self, cx: &mut Context<Self>) {
        self.hits.clear();
        if !self.query.is_empty() {
            self.hits.extend(
                self.entries
                    .iter()
                    .enumerate()
                    .filter(|(_, entry)| {
                        (self.tab == Section::All || self.tab == entry.category)
                            && entry.text.contains(&self.query)
                    })
                    .map(|(i, _)| i),
            );
        }
        self.cursor = 0;
        self.scroll
            .scroll_to_item_strict(0, gpui::ScrollStrategy::Top);
        cx.notify();
    }
    fn dismiss(&self, w: &mut Window, cx: &mut Context<Self>) {
        let _ = self.chrome.update(cx, |s, cx| s.dismiss(w, cx));
    }
    fn open(&self, pos: usize, w: &mut Window, cx: &mut Context<Self>) {
        let Some(&index) = self.hits.get(pos) else {
            return;
        };
        let id = &self.entries[index].id;
        if self.library.read(cx).title(id).is_none() {
            return;
        }
        self.dismiss(w, cx);
        if let Some(access) = cx.try_global::<CatalogAccess>().copied() {
            self.library
                .update(cx, |lib, cx| (access.open)(lib, id.clone(), w, cx));
        } else {
            self.library.update(cx, |_, cx| {
                cx.emit(crate::LibraryAction::Detail(id.clone()))
            });
        }
    }
    fn geometry(w: &Window) -> (usize, f32) {
        let inner = (f32::from(w.viewport_size().width) - 32.).min(1040.) - 42.;
        let columns = ((inner + 24.) / 200.).floor().max(1.) as usize;
        (
            columns,
            ((inner - 24. * (columns - 1) as f32) / columns as f32).clamp(1., 200.),
        )
    }
    fn key(&mut self, e: &KeyDownEvent, w: &mut Window, cx: &mut Context<Self>) {
        if self.field.read(cx).is_composing() {
            return;
        }
        let key = e.keystroke.key.as_str();
        let input = self.field.read(cx).focus_handle(cx);
        let grid = self.result_focus.is_focused(w);
        if key == "escape" {
            self.dismiss(w, cx);
        } else if key == "tab" {
            let mut stops = vec![input];
            stops.extend(self.tab_focus.iter().cloned());
            if !self.hits.is_empty() {
                stops.push(self.result_focus.clone());
            }
            let index = stops.iter().position(|h| h.is_focused(w)).unwrap_or(0);
            let next = if e.keystroke.modifiers.shift {
                (index + stops.len() - 1) % stops.len()
            } else {
                (index + 1) % stops.len()
            };
            stops[next].focus(w);
        } else if input.is_focused(w) && key == "enter" {
            self.open(0, w, cx);
        } else if input.is_focused(w) && key == "down" && !self.hits.is_empty() {
            self.cursor = 0;
            self.result_focus.focus(w);
        } else if grid && !self.hits.is_empty() {
            let (cols, _) = Self::geometry(w);
            self.cursor = match key {
                "up" if self.cursor < cols => {
                    input.focus(w);
                    0
                }
                "up" => self.cursor - cols,
                "down" => (self.cursor + cols).min(self.hits.len() - 1),
                "left" => self.cursor.saturating_sub(1),
                "right" => (self.cursor + 1).min(self.hits.len() - 1),
                "home" => 0,
                "end" => self.hits.len() - 1,
                "enter" => {
                    self.open(self.cursor, w, cx);
                    return cx.stop_propagation();
                }
                _ => return,
            };
            self.scroll
                .scroll_to_item(self.cursor / cols, gpui::ScrollStrategy::Center);
        } else {
            return;
        }
        cx.stop_propagation();
        cx.notify();
    }
    fn results(&self, w: &Window, cx: &mut Context<Self>) -> Div {
        if self.hits.is_empty() {
            return div().p_5().child(
                div()
                    .py_6()
                    .px_3()
                    .text_center()
                    .text_sm()
                    .text_color(muted())
                    .child(
                        if self.query.is_empty() {
                            "Type a title to search."
                        } else {
                            cx.try_global::<CatalogAccess>()
                                .map(|a| (a.status)(self.library.read(cx)))
                                .filter(|s| !s.is_empty())
                                .unwrap_or("No local matches found.")
                        }
                        .to_owned(),
                    ),
            );
        }
        let (cols, width) = Self::geometry(w);
        let rows = self.hits.len().div_ceil(cols);
        let row_height = 384.;
        let height =
            (px(rows as f32 * row_height + 40.)).min(w.viewport_size().height * 0.8 - px(134.));
        let focused = self.result_focus.is_focused(w);
        div()
            .p_5()
            .h(height)
            .min_h_0()
            .track_focus(&self.result_focus)
            .child(
                gpui::uniform_list(
                    "search-result-posters",
                    rows,
                    cx.processor(move |this, range: std::ops::Range<usize>, _, cx| {
                        range
                            .map(|row| {
                                let mut line = div().flex().gap_6().h(px(row_height));
                                for pos in row * cols..((row + 1) * cols).min(this.hits.len()) {
                                    let id = &this.entries[this.hits[pos]].id;
                                    let access = cx.try_global::<CatalogAccess>().copied();
                                    let card = this.library.update(cx, |lib, cx| {
                                        let item = lib.title(id)?;
                                        Some(if let Some(access) = access {
                                            (access.card)(lib, item, pos, width, width * 1.5, cx)
                                        } else {
                                            div()
                                                .id(("search-poster", pos))
                                                .w(px(width))
                                                .flex()
                                                .flex_col()
                                                .gap_2()
                                                .cursor_pointer()
                                                .child(
                                                    div()
                                                        .w_full()
                                                        .h(px(width * 1.5))
                                                        .rounded_xl()
                                                        .bg(surface())
                                                        .flex()
                                                        .items_center()
                                                        .justify_center()
                                                        .child(
                                                            svg()
                                                                .path(if item.kind == "movie" {
                                                                    "movie"
                                                                } else {
                                                                    "tv"
                                                                })
                                                                .size(px(28.))
                                                                .text_color(muted()),
                                                        ),
                                                )
                                                .child(
                                                    div()
                                                        .text_sm()
                                                        .font_weight(FontWeight::MEDIUM)
                                                        .truncate()
                                                        .child(item.title.clone()),
                                                )
                                                .child(
                                                    div()
                                                        .text_xs()
                                                        .text_color(muted())
                                                        .child(item.metadata(None)),
                                                )
                                        })
                                    });
                                    if let Some(card) = card {
                                        line = line.child(
                                            card.when(focused && pos == this.cursor, |v| {
                                                v.border_2().border_color(theme::accent())
                                            })
                                            .on_click(
                                                cx.listener(move |p, _, w, cx| p.open(pos, w, cx)),
                                            ),
                                        );
                                    }
                                }
                                line
                            })
                            .collect()
                    }),
                )
                .size_full()
                .track_scroll(self.scroll.clone()),
            )
    }
}

impl Render for Palette {
    fn render(&mut self, w: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let tabs = div()
            .h(px(49.))
            .flex_shrink_0()
            .px_5()
            .gap_1()
            .flex()
            .items_center()
            .border_b_1()
            .border_color(tint(ink(), 0.08));
        let mut tab_buttons = Vec::with_capacity(self.tabs.len());
        for (i, &tab) in self.tabs.iter().enumerate() {
            let selected = tab == self.tab;
            let label = match tab {
                Section::All => "All",
                Section::Series => "Series",
                _ => tab.label(),
            };
            tab_buttons.push(
                div()
                    .id(("search-tab", i))
                    .track_focus(&self.tab_focus[i])
                    .h(px(32.))
                    .px_4()
                    .flex()
                    .items_center()
                    .rounded_full()
                    .text_xs()
                    .font_weight(FontWeight::SEMIBOLD)
                    .cursor_pointer()
                    .text_color(if selected { theme::bg() } else { muted() })
                    .when(!selected, |v| {
                        v.hover(|s| s.bg(theme::active_bg()).text_color(ink()))
                    })
                    .focus(focus_ring)
                    .child(label)
                    .on_click(cx.listener(move |p, _, _, cx| {
                        p.tab = tab;
                        p.filter(cx);
                    }))
                    .on_key_down(cx.listener(move |p, e: &KeyDownEvent, _, cx| {
                        if matches!(e.keystroke.key.as_str(), "enter" | "space") {
                            p.tab = tab;
                            p.filter(cx);
                            cx.stop_propagation();
                        }
                    }))
                    .into_any_element(),
            );
        }
        let tabs = tabs.child(SelectionStrip {
            id: "search-types",
            active: self.tabs.iter().position(|&tab| tab == self.tab),
            buttons: tab_buttons,
            gap: 4.,
        });
        let dialog = div()
            .occlude()
            .flex()
            .flex_col()
            .overflow_hidden()
            .w_full()
            .max_w(px(1040.))
            .max_h(w.viewport_size().height * 0.8)
            .relative()
            .rounded(theme::radius::xxl())
            .border_1()
            .border_color(tint(ink(), 0.04))
            .bg(tint(gpui::rgb(SEARCH_GLASS), 0.65))
            .shadow(vec![shadow(24., 72., 0.48)])
            // .loom-search-surface: blur(22px) saturate(130%).
            .child(crate::ui::backdrop_blur(22., theme::radius::xxl()))
            .child(self.field.clone())
            .child(tabs)
            .child(self.results(w, cx))
            .child(
                div()
                    .flex_shrink_0()
                    .px_5()
                    .py_2()
                    .border_t_1()
                    .border_color(tint(ink(), 0.08))
                    .text_xs()
                    .text_color(muted())
                    .child("Arrow keys navigate · Return opens · Esc closes"),
            );
        div()
            .absolute()
            .inset_0()
            .flex()
            .items_start()
            .justify_center()
            .px_4()
            .pt(w.viewport_size().height * 0.12)
            .capture_key_down(cx.listener(Self::key))
            .child(
                div()
                    .id("search-scrim")
                    .absolute()
                    .inset_0()
                    .occlude()
                    .bg(gpui::black().opacity(0.80))
                    .on_mouse_down(
                        MouseButton::Left,
                        cx.listener(|p, _, w, cx| {
                            p.dismiss(w, cx);
                            cx.stop_propagation();
                        }),
                    ),
            )
            .child(dialog.with_animation(
                "open-search-dialog",
                Animation::new(Duration::from_millis(150)).with_easing(gpui::ease_in_out),
                |v, t| v.opacity(t),
            ))
    }
}

// --loom-search-glass-tint: 88% #111 + 12% white, then mixed with 15% black.
const SEARCH_GLASS: u32 = 0x272727;

fn frame_end(window: &Window) -> gpui::Pixels {
    let width = window.viewport_size().width;
    let inset = (width * 0.026).clamp(px(32.), px(56.));
    (inset * 2.).max((width - px(80.) - px(1440.)) * 0.5)
}

fn cycle_focus(stops: &[FocusHandle], key: &KeyDownEvent, window: &mut Window) {
    if stops.is_empty() {
        return;
    }
    let previous =
        key.keystroke.key == "up" || (key.keystroke.key == "tab" && key.keystroke.modifiers.shift);
    let next = match stops.iter().position(|h| h.is_focused(window)) {
        Some(i) if previous => (i + stops.len() - 1) % stops.len(),
        Some(i) => (i + 1) % stops.len(),
        None if previous => stops.len() - 1,
        None => 0,
    };
    stops[next].focus(window);
}

#[derive(IntoElement)]
struct SelectionStrip {
    id: &'static str,
    active: Option<usize>,
    buttons: Vec<AnyElement>,
    gap: f32,
}

#[derive(Clone, Copy)]
struct SelectionMotion {
    from: gpui::Bounds<gpui::Pixels>,
    to: gpui::Bounds<gpui::Pixels>,
    started: std::time::Instant,
}

impl SelectionMotion {
    fn position(self, now: std::time::Instant) -> (gpui::Bounds<gpui::Pixels>, bool) {
        let t = now.duration_since(self.started).as_secs_f32();
        if self.from == self.to || t >= 0.36 {
            return (self.to, false);
        }
        // The two real roots of Electron's overdamped spring (m=.7, k=520, c=42).
        let slow = -17.46434_f32;
        let fast = -42.53566_f32;
        let factor = 1. - (fast * (slow * t).exp() - slow * (fast * t).exp()) / (fast - slow);
        let x = self.from.origin.x + (self.to.origin.x - self.from.origin.x) * factor;
        let width = self.from.size.width + (self.to.size.width - self.from.size.width) * factor;
        (
            gpui::Bounds::new(
                point(x, self.to.origin.y),
                gpui::size(width, self.to.size.height),
            ),
            true,
        )
    }
}

impl RenderOnce for SelectionStrip {
    fn render(self, w: &mut Window, cx: &mut App) -> impl IntoElement {
        let motion = w.use_keyed_state(self.id, cx, |_, _| None::<SelectionMotion>);
        let paint = motion.clone();
        let selected = self.active;
        div()
            .relative()
            .h_full()
            .flex()
            .items_center()
            .child(
                gpui::canvas(
                    |_, _, _| (),
                    move |_, _, w, cx| {
                        if let Some(m) = *paint.read(cx) {
                            let (bounds, moving) = m.position(std::time::Instant::now());
                            w.paint_quad(
                                gpui::fill(bounds, theme::text())
                                    .corner_radii(bounds.size.height * 0.5),
                            );
                            if moving {
                                w.request_animation_frame();
                            }
                        }
                    },
                )
                .absolute()
                .inset_0(),
            )
            .child(
                div()
                    .relative()
                    .h_full()
                    .flex()
                    .items_center()
                    .gap(px(self.gap))
                    .children(self.buttons)
                    .on_children_prepainted(move |bounds, _, cx| {
                        let Some(&target) = selected.and_then(|i| bounds.get(i)) else {
                            motion.update(cx, |m, _| *m = None);
                            return;
                        };
                        if motion.read(cx).as_ref().is_some_and(|m| m.to == target) {
                            return;
                        }
                        let now = std::time::Instant::now();
                        motion.update(cx, |m, _| {
                            let from = m.map_or(target, |m| m.position(now).0);
                            *m = Some(SelectionMotion {
                                from,
                                to: target,
                                started: now,
                            });
                        });
                    }),
            )
    }
}

impl Desktop {
    fn catalog_filters(
        &self,
        chrome: &Entity<Chrome>,
        access: CatalogAccess,
        end: gpui::Pixels,
        cx: &mut Context<Self>,
    ) -> Div {
        const OPTIONS: [&str; 4] = ["All", "In Progress", "Unwatched", "Watched"];
        let library = self.library.read(cx);
        let selected = (access.filter)(library);
        let section = library.section();
        let open = chrome.read(cx).filter_open == Some(section);
        let dismiss = chrome.clone();
        let trigger = chrome.read(cx).filter_trigger.clone();
        let toggle = move |state: &mut Chrome, w: &mut Window, cx: &mut Context<Chrome>| {
            if state.filter_open == Some(section) {
                state.filter_open = None;
                state.filter_trigger.focus(w);
            } else {
                state.filter_open = Some(section);
                state.filter_stops[selected.min(OPTIONS.len() - 1)].focus(w);
            }
            cx.notify();
        };
        let click = chrome.clone();
        let key = chrome.clone();
        let button = glass()
            .id("shell-filter-trigger")
            .size(px(48.))
            .track_focus(&trigger)
            .bg(if selected == 0 {
                gpui::black().opacity(0.55)
            } else {
                theme::active_bg().into()
            })
            .border_color(tint(ink(), 0.12))
            .text_color(tint(ink(), 0.70))
            .flex()
            .items_center()
            .justify_center()
            .cursor_pointer()
            .hover(|s| s.bg(theme::surface_3()).text_color(ink()))
            .focus(focus_ring)
            .tooltip(hint("Filter library"))
            .child(svg().path("filter").size(px(16.)))
            .on_click(move |_, w, cx| click.update(cx, |s, cx| toggle(s, w, cx)))
            .on_key_down(move |e, w, cx| {
                if matches!(e.keystroke.key.as_str(), "enter" | "space" | "down") {
                    key.update(cx, |s, cx| toggle(s, w, cx));
                    cx.stop_propagation();
                }
            });
        let mut layer = div().absolute().inset_0();
        if open {
            layer = layer.child(
                div()
                    .id("filter-dismiss")
                    .absolute()
                    .inset_0()
                    .occlude()
                    .on_mouse_down(MouseButton::Left, move |_, w, cx| {
                        dismiss.update(cx, |s, cx| {
                            s.filter_open = None;
                            s.filter_trigger.focus(w);
                            cx.notify();
                        });
                        cx.stop_propagation();
                    }),
            );
        }
        let mut controls = div()
            .absolute()
            .right(end)
            .top(px(24.))
            .flex()
            .flex_col()
            .items_end()
            .gap_2()
            .child(button);
        if open {
            let stops = chrome.read(cx).filter_stops.clone();
            let dismiss = chrome.clone();
            let mut menu = div()
                .id("library-filter-options")
                .occlude()
                .w(px(256.))
                .p_2()
                .py_3()
                .max_h(px(416.))
                .overflow_y_scroll().restrict_scroll_axis()
                .rounded(theme::radius::xxl())
                .border_1()
                .border_color(tint(ink(), 0.12))
                .bg(tint(gpui::rgb(SEARCH_GLASS), 0.96))
                .shadow(vec![shadow(24., 72., 0.62)]);
            for (i, label) in OPTIONS.into_iter().enumerate() {
                let state = chrome.clone();
                let select = move |app: &mut Desktop, w: &mut Window, cx: &mut Context<Desktop>| {
                    app.library
                        .update(cx, |lib, cx| (access.set_filter)(lib, i, cx));
                    state.update(cx, |s, cx| {
                        s.filter_open = None;
                        s.filter_trigger.focus(w);
                        cx.notify();
                    });
                    cx.notify();
                };
                let keyboard = select.clone();
                menu = menu.child(
                    div()
                        .id(("filter-option", i))
                        .track_focus(&stops[i])
                        .h(px(40.))
                        .px_3()
                        .flex()
                        .items_center()
                        .justify_between()
                        .rounded_md()
                        .text_sm()
                        .text_color(if i == selected { ink() } else { muted() })
                        .when(i == selected, |v| v.bg(theme::active_bg()))
                        .cursor_pointer()
                        .hover(|s| s.bg(theme::active_bg()).text_color(ink()))
                        .focus(focus_ring)
                        .child(label)
                        .when(i == selected, |v| {
                            v.child(svg().path("check").size(px(14.)))
                        })
                        .on_click(cx.listener(move |app, _, w, cx| select(app, w, cx)))
                        .on_key_down(cx.listener(move |app, e: &KeyDownEvent, w, cx| {
                            if matches!(e.keystroke.key.as_str(), "enter" | "space") {
                                keyboard(app, w, cx);
                                cx.stop_propagation();
                            }
                        })),
                );
            }
            controls = controls.child(menu.on_key_down(move |e, w, cx| {
                match e.keystroke.key.as_str() {
                    "escape" => dismiss.update(cx, |s, cx| {
                        s.filter_open = None;
                        s.filter_trigger.focus(w);
                        cx.notify();
                    }),
                    "up" | "down" | "tab" => cycle_focus(&stops, e, w),
                    _ => return,
                }
                cx.stop_propagation();
            }));
        }
        layer.child(controls)
    }
}

fn focus_ring(style: gpui::StyleRefinement) -> gpui::StyleRefinement {
    style.shadow(vec![BoxShadow {
        color: theme::accent().into(),
        offset: point(px(0.), px(0.)),
        blur_radius: px(0.),
        spread_radius: px(2.),
    }])
}
