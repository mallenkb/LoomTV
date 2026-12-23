use crate::{
    Desktop,
    settings::{self, RowTarget, Tab},
    theme,
};
use anyhow::{Context as _, Result};
use gpui::{Context, Div, Window, div, prelude::*, px};
use serde::{Deserialize, Serialize};
use std::{
    cell::{Cell, RefCell},
    fs,
    path::PathBuf,
};

#[derive(Clone, Copy, Default, PartialEq, Serialize, Deserialize)]
pub(crate) enum Accent {
    #[default]
    Sunbeam,
    Ember,
    Cobalt,
    Tide,
    Aurora,
}

#[derive(Clone, Copy, Serialize, Deserialize)]
#[serde(default)]
struct Appearance {
    light: bool,
    override_profile: bool,
    classic: bool,
    accent: Accent,
    text_size: u8,
    last_tab: Option<Tab>,
}
impl Default for Appearance {
    fn default() -> Self {
        Self {
            light: false,
            override_profile: false,
            classic: false,
            accent: Accent::Sunbeam,
            text_size: 16,
            last_tab: None,
        }
    }
}

thread_local! { static CURRENT: Cell<Appearance> = Cell::new(Appearance::default()); }

#[derive(Deserialize, Default)]
#[serde(default, rename_all = "camelCase")]
pub(crate) struct ProfileTheme {
    mode: Option<String>,
    color: Option<String>,
    home_style: Option<String>,
    #[serde(flatten)]
    profile_sidebar: SidebarLayout,
    #[serde(skip, default = "local_sidebar")]
    local_sidebar: Option<SidebarLayout>,
}

#[derive(Clone, Default, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub(crate) struct SidebarLayout {
    pub sidebar_order: Vec<String>,
    pub hidden_sidebar_items: Vec<String>,
}
impl std::ops::Deref for ProfileTheme {
    type Target = SidebarLayout;
    fn deref(&self) -> &Self::Target {
        self.local_sidebar.as_ref().unwrap_or(&self.profile_sidebar)
    }
}
thread_local! { static SIDEBAR:RefCell<Option<SidebarLayout>>=const {RefCell::new(None)}; }
fn local_sidebar() -> Option<SidebarLayout> {
    SIDEBAR.with_borrow(Clone::clone)
}

thread_local! { static LIVE:Cell<Option<Appearance>>=const {Cell::new(None)}; }

pub(crate) fn set_profile(theme: Option<&ProfileTheme>) {
    LIVE.set(theme.map(|t| Appearance {
        light: t.mode.as_deref() == Some("light"),
        classic: t.home_style.as_deref() == Some("default"),
        accent: match t.color.as_deref() {
            Some("red") => Accent::Ember,
            Some("blue") => Accent::Cobalt,
            Some("orange") => Accent::Tide,
            Some("twitch") => Accent::Aurora,
            _ => Accent::Sunbeam,
        },
        ..Appearance::default()
    }));
}

fn effective() -> Appearance {
    let local = CURRENT.get();
    if let Some(profile) = LIVE.get().filter(|_| !local.override_profile) {
        Appearance {
            text_size: local.text_size,
            ..profile
        }
    } else {
        local
    }
}

fn path() -> Result<PathBuf> {
    Ok(dirs::config_dir()
        .context("Cannot locate application settings")?
        .join("LoomTV GPUI")
        .join("appearance.json"))
}

pub fn load() {
    let sidebar = path()
        .ok()
        .and_then(|p| fs::read(p.with_file_name("sidebar.json")).ok())
        .and_then(|bytes| serde_json::from_slice(&bytes).ok())
        .flatten();
    SIDEBAR.set(sidebar);
    if let Some(mut settings) = path()
        .ok()
        .and_then(|p| fs::read(p).ok())
        .and_then(|bytes| serde_json::from_slice::<Appearance>(&bytes).ok())
    {
        settings.text_size = settings.text_size.clamp(14, 20);
        CURRENT.set(settings);
    }
}

fn save(settings: Appearance) -> Result<()> {
    let path = path()?;
    write_preferences(&path, &settings)?;
    CURRENT.set(settings);
    Ok(())
}

fn write_preferences(path: &std::path::Path, value: &impl Serialize) -> Result<()> {
    let directory = path.parent().context("Invalid settings path")?;
    fs::create_dir_all(directory)?;
    let mut temporary = tempfile::NamedTempFile::new_in(directory)?;
    serde_json::to_writer(&mut temporary, value)?;
    temporary.persist(path)?;
    Ok(())
}

pub fn classic() -> bool {
    effective().classic
}

pub fn text_size() -> f32 {
    f32::from(CURRENT.get().text_size)
}

pub fn rgb(base: u32) -> gpui::Rgba {
    let settings = effective();
    let foreground = settings.accent.color();
    let light = settings.light && settings.classic;
    let color = match base {
        0xffac38 | 0xffbd5f => foreground,
        0x10151b | 0x131313 | 0x191919 if !light => 0x050608,
        0x171d25 | 0x1b222d | 0x202020 if !light => 0x111111,
        0x303a49 | 0x2a2a2a if !light => 0x202022,
        0xf0f2f4 | 0xf5f2ee if !light => 0xffffff,
        0xb6afa6 | 0xa5b0bc if !light => 0xa3a3a3,
        _ if !light => base,
        0x10151b | 0x131313 => 0xf5f5f5,
        0x1b222d | 0x171d25 | 0x191919 | 0x202020 | 0x282828 => 0xffffff,
        0x303a49 | 0x2a2a2a | 0x393b40 | 0x374456 | 0x35465a => 0xd6d8da,
        0x292b30 | 0x252d39 | 0x293240 | 0x323232 | 0x364253 => 0xe4e5e7,
        0xffaaa3 => 0x9c291e,
        0x8fd0ff => 0x17578c,
        0x333333 => 0xb2b4b7,
        0xf0f2f4 | 0xf5f2ee => 0x191a1c,
        0xb6afa6 | 0xa5b0bc => 0x525252,
        0x604a2c | 0x382a18 | 0x48351f | 0x392b1b => 0xe8dccb,
        _ => base,
    };
    gpui::rgb(color)
}

impl Accent {
    fn color(self) -> u32 {
        match self {
            Accent::Sunbeam => 0xfc9c03,
            Accent::Ember => 0xe20c17,
            Accent::Cobalt => 0x0367fc,
            Accent::Tide => 0x05d3eb,
            Accent::Aurora => 0x9449fc,
        }
    }
}

pub(crate) fn light() -> bool {
    let s = effective();
    s.classic && s.light
}
pub(crate) fn light_text() -> gpui::Rgba {
    rgb(0xf0f2f4)
}
pub(crate) fn last_settings_tab() -> Tab {
    CURRENT.get().last_tab.unwrap_or(Tab::Library)
}
pub(crate) fn remember_settings_tab(page: Tab) -> Result<()> {
    let s = CURRENT.get();
    if s.last_tab != Some(page) {
        save(Appearance {
            last_tab: Some(page),
            ..s
        })
    } else {
        Ok(())
    }
}

impl Desktop {
    fn change_appearance(&mut self, change: impl FnOnce(&mut Appearance), cx: &mut Context<Self>) {
        let previous = effective();
        let mut next = previous;
        change(&mut next);
        next.last_tab = CURRENT.get().last_tab;
        next.override_profile = CURRENT.get().override_profile
            || (next.light, next.classic, next.accent)
                != (previous.light, previous.classic, previous.accent);
        if let Err(error) = save(next) {
            self.notice = format!("Could not save appearance. {error}");
        }
        cx.refresh_windows();
    }
    pub(crate) fn appearance(&self, target: &RowTarget, cx: &mut Context<Self>) -> Div {
        let s = effective();
        let segmented = |title: &'static str,
                         desc: &'static str,
                         options: [&'static str; 2],
                         active: usize,
                         enabled: bool,
                         change: fn(&mut Appearance, usize),
                         cx: &mut Context<Desktop>| {
            let mut choices = div()
                .flex_none()
                .flex()
                .items_center()
                .p(px(2.))
                .h(px(36.))
                .border_1()
                .border_color(settings::edge())
                .bg(settings::control_bg())
                .rounded(if classic() { px(8.) } else { px(999.) });
            for (index, name) in options.into_iter().enumerate() {
                choices = choices.child(
                    settings::control((title, index), name, false)
                        .h(px(30.))
                        .border_0()
                        .bg(if active == index {
                            theme::active_bg()
                        } else {
                            gpui::transparent_black().into()
                        })
                        .text_color(if active == index {
                            settings::ink()
                        } else {
                            settings::muted_ink()
                        })
                        .when(!enabled, |v| {
                            v.opacity(0.5).tab_stop(false).cursor_default()
                        })
                        .when(enabled, |v| {
                            v.on_click(cx.listener(move |app, _, _, cx| {
                                app.change_appearance(|s| change(s, index), cx)
                            }))
                        }),
                );
            }
            target.mark(
                title,
                settings::row()
                    .child(settings::labels(title, desc))
                    .child(choices),
            )
        };
        let mut accents = div().flex().flex_wrap().gap_2();
        for (name, accent) in [
            ("Sunbeam", Accent::Sunbeam),
            ("Ember", Accent::Ember),
            ("Cobalt", Accent::Cobalt),
            ("Tide", Accent::Tide),
            ("Aurora", Accent::Aurora),
        ] {
            let selected = s.accent == accent;
            accents = accents.child(
                settings::control(name, "", selected)
                    .child(
                        div()
                            .size(px(16.))
                            .flex()
                            .items_center()
                            .justify_center()
                            .text_size(px(11.))
                            .text_color(if accent == Accent::Sunbeam || accent == Accent::Tide {
                                theme::accent_foreground()
                            } else {
                                theme::text()
                            })
                            .bg(gpui::rgb(accent.color()))
                            .rounded_full()
                            .when(selected, |v| v.child("✓")),
                    )
                    .child(name)
                    .on_click(cx.listener(move |app, _, _, cx| {
                        app.change_appearance(|s| s.accent = accent, cx)
                    })),
            );
        }
        let mut theme_rows = settings::card()
            .child(segmented(
                "Appearance",
                if s.classic {
                    "Dark or light surfaces across the app."
                } else {
                    "The Modern Home layout is always dark."
                },
                ["Dark", "Light"],
                usize::from(s.classic && s.light),
                s.classic,
                |s, i| s.light = i == 1,
                cx,
            ))
            .child(
                target.mark(
                    "Accent color",
                    settings::row()
                        .flex_col()
                        .items_start()
                        .child(settings::labels(
                            "Accent color",
                            "Used for buttons, progress, and selection.",
                        ))
                        .child(accents),
                ),
            );
        if LIVE.get().is_some() && CURRENT.get().override_profile {
            theme_rows = theme_rows.child(
                settings::row()
                    .child(settings::labels(
                        "Profile theme",
                        "Use the appearance saved in Electron.",
                    ))
                    .child(settings::action(
                        "restore-theme",
                        "Use profile theme",
                        cx,
                        |app, _, cx| {
                            if let Err(e) = save(Appearance {
                                override_profile: false,
                                ..CURRENT.get()
                            }) {
                                app.notice = e.to_string();
                            }
                            cx.refresh_windows();
                        },
                    )),
            );
        }
        let size = |id: &'static str,
                    name: &'static str,
                    step: i8,
                    enabled: bool,
                    cx: &mut Context<Desktop>| {
            settings::control(id, name, false)
                .when(!enabled, |v| {
                    v.opacity(0.5).cursor_default().tab_stop(false)
                })
                .when(enabled, |v| {
                    v.on_click(cx.listener(move |app, _, _: &mut Window, cx| {
                        app.change_appearance(
                            |s| s.text_size = s.text_size.saturating_add_signed(step).clamp(14, 20),
                            cx,
                        )
                    }))
                })
        };
        settings::stack()
            .child(settings::group("THEME", theme_rows))
            .child(settings::group(
                "HOME",
                settings::card().child(segmented(
                    "Home layout",
                    "Modern has a full-bleed hero. Classic is a denser grid.",
                    ["Modern", "Classic"],
                    usize::from(s.classic),
                    true,
                    |s, i| s.classic = i == 1,
                    cx,
                )),
            ))
            .child(settings::group(
                "TEXT",
                settings::card().child(
                    target.mark(
                        "Text size",
                        settings::row()
                            .child(settings::labels(
                                "Text size",
                                "Adjust the text size on this device.",
                            ))
                            .child(size("smaller", "Smaller", -1, s.text_size > 14, cx))
                            .child(settings::badge(format!("{} px", s.text_size)))
                            .child(size("larger", "Larger", 1, s.text_size < 20, cx)),
                    ),
                ),
            ))
    }
}

const SIDEBAR_ITEMS: [(&str, &str, &str); 6] = [
    ("anime", "Anime", "anime"),
    ("tv", "TV Shows", "tv"),
    ("movies", "Movies", "movie"),
    ("discover", "Discover", "discover"),
    ("my-list", "My List", "list"),
    ("divider", "Divider", "more"),
];

impl SidebarLayout {
    fn native_items(&self) -> Vec<usize> {
        let mut items = Vec::with_capacity(SIDEBAR_ITEMS.len());
        for id in &self.sidebar_order {
            if let Some(i) = SIDEBAR_ITEMS.iter().position(|item| item.0 == id)
                && !items.contains(&i)
            {
                items.push(i);
            }
        }
        for i in 0..SIDEBAR_ITEMS.len() {
            if !items.contains(&i) {
                items.push(i);
            }
        }
        items
    }
}

#[derive(Clone)]
struct SidebarDrag(usize);
impl gpui::Render for SidebarDrag {
    fn render(&mut self, _: &mut Window, _: &mut Context<Self>) -> impl IntoElement {
        settings::badge(SIDEBAR_ITEMS[self.0].1)
    }
}
impl Desktop {
    fn save_sidebar(&mut self, layout: Option<SidebarLayout>, cx: &mut Context<Self>) {
        let Some(profile) = self.profile_theme.as_mut() else {
            return;
        };
        let result =
            path().and_then(|p| write_preferences(&p.with_file_name("sidebar.json"), &layout));
        if let Err(e) = result {
            self.notice = format!("Could not save the sidebar. {e}");
        } else {
            SIDEBAR.set(layout.clone());
            profile.local_sidebar = layout;
        }
        cx.notify();
    }
    fn move_sidebar_item(&mut self, from: usize, to: usize, cx: &mut Context<Self>) {
        let Some(profile) = self.profile_theme.as_ref() else {
            return;
        };
        let mut order = profile.native_items();
        let Some(position) = order.iter().position(|i| *i == from) else {
            return;
        };
        if to >= order.len() || to == position {
            return;
        }
        order.remove(position);
        order.insert(to, from);
        let mut layout = (**profile).clone();
        layout.sidebar_order = order
            .into_iter()
            .map(|i| SIDEBAR_ITEMS[i].0.to_owned())
            .collect();
        self.save_sidebar(Some(layout), cx);
    }
    pub(crate) fn sidebar_settings(
        &self,
        target: &RowTarget,
        cx: &mut Context<Self>,
    ) -> Option<gpui::AnyElement> {
        let profile = self.profile_theme.as_ref()?;
        let mut list = settings::card();
        for (pos, idx) in profile.native_items().into_iter().enumerate() {
            let (id, title, icon) = SIDEBAR_ITEMS[idx];
            let visible = !profile.hidden_sidebar_items.iter().any(|key| key == id);
            let drag = settings::control(("move-sidebar", idx), "⠿", false)
                .w(px(36.))
                .px_0()
                .tooltip(crate::shell::hint("Drag to reorder, or use the arrow keys"))
                .on_drag(SidebarDrag(idx), |drag, _, _, cx| cx.new(|_| drag.clone()))
                .on_key_down(cx.listener(move |app, e: &gpui::KeyDownEvent, _, cx| {
                    let to = match e.keystroke.key.as_str() {
                        "up" => pos.saturating_sub(1),
                        "down" => pos + 1,
                        _ => return,
                    };
                    app.move_sidebar_item(idx, to, cx);
                    cx.stop_propagation();
                }));
            let mut row = settings::row()
                .id(("sidebar-row", idx))
                .min_h(px(64.))
                .px_3()
                .py(px(10.))
                .on_drop(cx.listener(move |app, drag: &SidebarDrag, _, cx| {
                    app.move_sidebar_item(drag.0, pos, cx)
                }))
                .child(drag)
                .child(settings::outline(icon))
                .child(settings::labels(title, "").when(!visible, |v| v.opacity(0.4)));
            for (action, label, to) in [
                ("sidebar-up", "↑", pos.checked_sub(1)),
                (
                    "sidebar-down",
                    "↓",
                    (pos + 1 < SIDEBAR_ITEMS.len()).then_some(pos + 1),
                ),
            ] {
                row =
                    row.child(
                        settings::control((action, idx), label, false)
                            .w(px(36.))
                            .px_0()
                            .tooltip(crate::shell::hint(if action == "sidebar-up" {
                                "Move up"
                            } else {
                                "Move down"
                            }))
                            .when(to.is_none(), |v| {
                                v.tab_stop(false).opacity(0.4).cursor_default()
                            })
                            .when_some(to, |v, to| {
                                v.on_click(cx.listener(move |app, _, _, cx| {
                                    app.move_sidebar_item(idx, to, cx)
                                }))
                            }),
                    );
            }
            list = list.child(
                row.child(
                    settings::switch(id, visible)
                        .tooltip(crate::shell::hint(title))
                        .on_click(cx.listener(move |app, _, _, cx| {
                            let Some(profile) = app.profile_theme.as_ref() else {
                                return;
                            };
                            let mut layout = (**profile).clone();
                            if visible {
                                layout.hidden_sidebar_items.push(id.into());
                            } else {
                                layout.hidden_sidebar_items.retain(|key| key != id);
                            }
                            app.save_sidebar(Some(layout), cx);
                        })),
                ),
            );
        }
        let header = div()
            .flex()
            .items_center()
            .gap_2()
            .child(settings::heading("SIDEBAR").flex_1())
            .when(profile.local_sidebar.is_some(), |v| {
                v.child(settings::action(
                    "use-profile-sidebar",
                    "Use profile sidebar",
                    cx,
                    |app, _, cx| app.save_sidebar(None, cx),
                ))
            });
        Some(target.mark("Sidebar",div().flex().flex_col().gap_2().child(header)
            .child(div().text_xs().text_color(settings::muted_ink()).child("Drag to reorder, or use the arrows. Changes apply to the sidebar on this device.")).child(list)))
    }
}
