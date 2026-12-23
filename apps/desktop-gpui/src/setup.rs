use crate::ui::ScrollAxisExt as _;
use crate::media_shelf::content::{self as shelves, Kind, Preferences};
use crate::{profile_avatar, text_field::TextField, theme};
use anyhow::{Context as _, ensure};
use gpui::{
    Animation, AnimationExt, App, Context, Div, ElementId, Entity, EventEmitter, FocusHandle,
    Focusable, FontWeight, ImageSource, KeyDownEvent, ObjectFit, PathPromptOptions, Render, Rgba,
    ScrollHandle, SharedString, Stateful, Subscription, Window, bounce, div, ease_in_out, img,
    prelude::*, px, svg,
};
use serde::Deserialize;
use serde_json::{Value, json};
use std::path::PathBuf;
use std::{collections::BTreeMap, time::Duration};

const ACTIVE_BORDER: u32 = 0x44403c;
const ERROR_FILL: u32 = 0xef4444;
const ERROR_TEXT: u32 = 0xfecaca;
// The hover entries in lib/theme.ts darken every palette color by 14%.
const ACCENT_HOVER_FACTOR: f32 = 0.86;

struct LibraryType {
    kind: &'static str,
    label: &'static str,
    description: &'static str,
    formats: &'static str,
    icon: &'static str,
    active_icon: &'static str,
    shelf: Option<Kind>,
}

const TYPES: [LibraryType; 9] = [
    LibraryType {
        shelf: None,
        kind: "movies",
        label: "Movies",
        description: "Feature films and personal videos",
        formats: "MP4, MKV, AVI and more",
        icon: "movie",
        active_icon: "movie-active",
    },
    LibraryType {
        shelf: None,
        kind: "tvShows",
        label: "TV Shows",
        description: "Series organized by season",
        formats: "Episodes and season folders",
        icon: "tv",
        active_icon: "tv-active",
    },
    LibraryType {
        shelf: None,
        kind: "anime",
        label: "Anime",
        description: "Anime series and films",
        formats: "Series and movie folders",
        icon: "anime",
        active_icon: "anime-active",
    },
    LibraryType {
        shelf: Some(Kind::Photos),
        kind: "photos",
        label: "Photos",
        description: "Photos kept in their folder structure",
        formats: "JPEG, PNG and WebP",
        icon: "photos",
        active_icon: "photos",
    },
    LibraryType {
        shelf: Some(Kind::Music),
        kind: "music",
        label: "Music",
        description: "Artists, albums and tracks",
        formats: "MP3, FLAC, M4A and more",
        icon: "music",
        active_icon: "music",
    },
    LibraryType {
        shelf: Some(Kind::Audiobooks),
        kind: "audiobooks",
        label: "Audiobooks",
        description: "Books with chapters and progress",
        formats: "M4B, MP3 and more",
        icon: "headphones",
        active_icon: "headphones",
    },
    LibraryType {
        shelf: Some(Kind::Books),
        kind: "books",
        label: "Books",
        description: "Ebooks and documents",
        formats: "EPUB and PDF",
        icon: "book",
        active_icon: "book",
    },
    LibraryType {
        shelf: Some(Kind::Comics),
        kind: "comics",
        label: "Comics and manga",
        description: "Issues, volumes and manga",
        formats: "CBZ and PDF",
        icon: "shelf",
        active_icon: "shelf",
    },
    LibraryType {
        shelf: None,
        kind: "others",
        label: "Other videos",
        description: "Mixed video folders and custom collections",
        formats: "Detected by Loom",
        icon: "folders",
        active_icon: "folders",
    },
];

struct Provider {
    id: &'static str,
    label: &'static str,
    badge: &'static str,
    copy: &'static str,
    placeholder: &'static str,
    url: &'static str,
}
const PROVIDERS: [Provider; 4] = [
    Provider {
        id: "tmdb",
        label: "TMDB",
        badge: "Recommended",
        copy: "Posters, backdrops, cast, and ratings.",
        placeholder: "TMDB key or read token",
        url: "https://www.themoviedb.org/settings/api",
    },
    Provider {
        id: "tvdb",
        label: "TheTVDB",
        badge: "TV metadata",
        copy: "TV series, episodes, and artwork fallback.",
        placeholder: "TheTVDB API key",
        url: "https://thetvdb.com/api-information/signup",
    },
    Provider {
        id: "fanart",
        label: "Fanart.tv",
        badge: "Clearlogos",
        copy: "Clearlogos shown during playback.",
        placeholder: "Fanart.tv API key",
        url: "https://fanart.tv/get-an-api-key/#personal",
    },
    Provider {
        id: "omdb",
        label: "OMDb",
        badge: "Movies + completed",
        copy: "Ratings for movies and completed series, plus fallback title details.",
        placeholder: "OMDb API key",
        url: "https://www.omdbapi.com/apikey.aspx",
    },
];
const COLORS: [&str; 8] = [
    "ember", "gold", "crimson", "ocean", "violet", "teal", "rose", "slate",
];
const AVATARS: [&str; 12] = [
    "glyph-01", "glyph-02", "glyph-03", "glyph-04", "glyph-05", "glyph-06", "glyph-07", "glyph-08",
    "glyph-09", "glyph-10", "glyph-11", "glyph-12",
];

pub(super) fn muted(text: impl Into<SharedString>, size: f32) -> Div {
    div()
        .text_size(px(size))
        .text_color(theme::muted())
        .child(text.into())
}
pub(super) fn heading(text: impl Into<SharedString>, size: f32) -> Div {
    div()
        .font_weight(FontWeight::SEMIBOLD)
        .text_size(px(size))
        .child(text.into())
}
pub(super) fn message(text: impl Into<SharedString>, error: bool) -> Div {
    let red = gpui::rgb(ERROR_FILL);
    div()
        .rounded_xl()
        .border_1()
        .px_4()
        .py_3()
        .text_size(px(14.))
        .line_height(px(20.))
        .border_color(if error {
            Rgba { a: 0.3, ..red }
        } else {
            theme::border()
        })
        .bg(if error {
            Rgba { a: 0.1, ..red }
        } else {
            theme::surface_2()
        })
        .text_color(if error {
            gpui::rgb(ERROR_TEXT)
        } else {
            theme::muted()
        })
        .flex()
        .gap_2()
        .when(error, |v| {
            v.child(symbol("alert", 16., gpui::rgb(ERROR_TEXT)).mt(px(2.)))
        })
        .child(div().flex_1().min_w_0().child(text.into()))
}

pub(super) fn symbol(name: &'static str, size: f32, color: Rgba) -> Div {
    // Existing navigation assets match the Electron library type icons. Use the
    // Lucide 24-unit paths for controls that aren't part of the shell asset set.
    let lines: &[&[(f32, f32)]] = match name {
        "check" => &[&[(20., 6.), (9., 17.), (4., 12.)]],
        "right" => &[
            &[(5., 12.), (19., 12.)],
            &[(12., 5.), (19., 12.), (12., 19.)],
        ],
        "left" => &[
            &[(19., 12.), (5., 12.)],
            &[(12., 5.), (5., 12.), (12., 19.)],
        ],
        "plus" => &[&[(5., 12.), (19., 12.)], &[(12., 5.), (12., 19.)]],
        "x" => &[&[(6., 6.), (18., 18.)], &[(18., 6.), (6., 18.)]],
        "server" => &[
            &[
                (4., 3.),
                (20., 3.),
                (21., 4.),
                (21., 9.),
                (20., 10.),
                (4., 10.),
                (3., 9.),
                (3., 4.),
                (4., 3.),
            ],
            &[
                (4., 14.),
                (20., 14.),
                (21., 15.),
                (21., 20.),
                (20., 21.),
                (4., 21.),
                (3., 20.),
                (3., 15.),
                (4., 14.),
            ],
            &[(6., 6.5), (8., 6.5)],
            &[(6., 17.5), (8., 17.5)],
        ],
        "laptop" => &[&[
            (4., 16.),
            (4., 5.),
            (5., 4.),
            (19., 4.),
            (20., 5.),
            (20., 16.),
            (22., 20.),
            (2., 20.),
            (4., 16.),
            (20., 16.),
        ]],
        "grid" => &[
            &[(3., 3.), (10., 3.), (10., 10.), (3., 10.), (3., 3.)],
            &[(14., 3.), (21., 3.), (21., 10.), (14., 10.), (14., 3.)],
            &[(3., 14.), (10., 14.), (10., 21.), (3., 21.), (3., 14.)],
            &[(14., 14.), (21., 14.), (21., 21.), (14., 21.), (14., 14.)],
        ],
        "clapper" => &[
            &[
                (3., 10.),
                (21., 6.),
                (20., 2.),
                (2., 6.),
                (3., 10.),
                (3., 21.),
                (21., 21.),
                (21., 10.),
                (3., 10.),
            ],
            &[(7., 5.), (10., 8.)],
            &[(13., 3.), (16., 7.)],
        ],
        "eye-off" => &[
            &[(3., 3.), (21., 21.)],
            &[(10., 5.), (14., 5.), (18., 7.), (22., 12.), (19., 16.)],
            &[
                (6., 6.),
                (2., 12.),
                (6., 17.),
                (10., 19.),
                (14., 19.),
                (17., 18.),
            ],
        ],
        "photos" => &[
            &[(3., 3.), (19., 3.), (19., 18.), (3., 18.), (3., 3.)],
            &[(6., 21.), (22., 21.), (22., 6.)],
            &[(3., 16.), (8., 10.), (12., 14.), (15., 11.), (19., 15.)],
        ],
        "music" => &[
            &[(9., 18.), (9., 5.), (20., 3.), (20., 16.)],
            &[(9., 9.), (20., 7.)],
            &[
                (9., 17.),
                (6., 16.),
                (3., 18.),
                (3., 20.),
                (6., 21.),
                (9., 19.),
                (9., 17.),
            ],
            &[
                (20., 15.),
                (17., 14.),
                (14., 16.),
                (14., 18.),
                (17., 19.),
                (20., 17.),
                (20., 15.),
            ],
        ],
        "headphones" => &[
            &[
                (3., 17.),
                (3., 10.),
                (5., 6.),
                (9., 3.),
                (15., 3.),
                (19., 6.),
                (21., 10.),
                (21., 17.),
            ],
            &[
                (3., 13.),
                (7., 13.),
                (7., 20.),
                (4., 20.),
                (3., 18.),
                (3., 13.),
            ],
            &[
                (17., 13.),
                (21., 13.),
                (21., 18.),
                (20., 20.),
                (17., 20.),
                (17., 13.),
            ],
        ],
        "book" => &[&[
            (12., 6.),
            (8., 4.),
            (2., 4.),
            (2., 18.),
            (8., 18.),
            (12., 20.),
            (16., 18.),
            (22., 18.),
            (22., 4.),
            (16., 4.),
            (12., 6.),
            (12., 20.),
        ]],
        "alert" => &[
            &[
                (12., 2.),
                (16., 3.),
                (20., 6.),
                (22., 12.),
                (20., 18.),
                (16., 21.),
                (12., 22.),
                (8., 21.),
                (4., 18.),
                (2., 12.),
                (4., 6.),
                (8., 3.),
                (12., 2.),
            ],
            &[(12., 7.), (12., 13.)],
            &[(12., 16.), (12., 17.)],
        ],
        _ => &[],
    };
    let frame = div().size(px(size)).flex_shrink_0();
    if lines.is_empty() {
        return frame.child(svg().path(name).size_full().text_color(color));
    }
    frame.child(
        gpui::canvas(
            |_, _, _| (),
            move |bounds, _, window, _| {
                let scale = size / 24.;
                let point = |&(x, y): &(f32, f32)| {
                    bounds.origin + gpui::point(px(x * scale), px(y * scale))
                };
                let mut path = gpui::PathBuilder::stroke(px(2. * scale));
                for line in lines {
                    if let Some((first, rest)) = line.split_first() {
                        path.move_to(point(first));
                        for p in rest {
                            path.line_to(point(p));
                        }
                    }
                }
                if let Ok(path) = path.build() {
                    window.paint_path(path, color);
                }
            },
        )
        .size_full(),
    )
}

pub(super) fn tile(id: impl Into<ElementId>, active: bool) -> Stateful<Div> {
    div()
        .id(id)
        .tab_index(0)
        .flex()
        .p_4()
        .rounded_2xl()
        .border_1()
        .border_color(if active {
            gpui::rgb(ACTIVE_BORDER)
        } else {
            theme::border()
        })
        .bg(if active {
            theme::active_bg()
        } else {
            theme::surface()
        })
        .cursor_pointer()
        .hover(|s| s.border_color(theme::accent()).bg(theme::surface_2()))
        .active(|s| s.bg(theme::surface_3()))
        .focus(|s| s.border_2().border_color(theme::accent()))
}
pub(super) fn icon_tile(icon: &'static str, active: bool) -> Div {
    div()
        .size(px(40.))
        .flex_shrink_0()
        .rounded_xl()
        .flex()
        .justify_center()
        .items_center()
        .bg(if active {
            gpui::rgb(ACTIVE_BORDER)
        } else {
            theme::surface_3()
        })
        .child(symbol(
            icon,
            20.,
            if active {
                theme::text()
            } else {
                theme::accent()
            },
        ))
}
pub(super) fn forward_arrow(group: &'static str, hovered: bool) -> Div {
    let color = if hovered {
        theme::accent()
    } else {
        theme::muted()
    };
    div().w(px(20.)).child(
        symbol("right", 16., color)
            .relative()
            .group_hover(group, |s| s.opacity(1.))
            .with_animation(
                ("location-arrow", hovered as usize),
                Animation::new(Duration::from_millis(150)).with_easing(ease_in_out),
                move |arrow, t| arrow.left(px(if hovered { 4. * t } else { 0. })),
            ),
    )
}
pub(super) enum ButtonStyle {
    Primary,
    Outline,
    Link,
    Danger,
}
pub(super) fn button<T: 'static>(
    id: impl Into<ElementId>,
    label: impl Into<SharedString>,
    style: ButtonStyle,
    enabled: bool,
    cx: &mut Context<T>,
    action: impl Fn(&mut T, &mut Window, &mut Context<T>) + 'static,
) -> Stateful<Div> {
    let mut control = div()
        .id(id)
        .h(px(40.))
        .flex_shrink_0()
        .px_4()
        .gap_2()
        .rounded_lg()
        .when(!crate::appearance::classic(), |v| v.rounded_full())
        .flex()
        .items_center()
        .justify_center()
        .border_1()
        .border_color(gpui::transparent_black())
        .font_weight(FontWeight::MEDIUM)
        .text_size(px(14.));
    control = match style {
        ButtonStyle::Primary => control
            .bg(theme::accent())
            .text_color(theme::accent_foreground())
            .when(enabled, |v| {
                v.hover(|s| {
                    s.bg({
                        let color = theme::accent();
                        Rgba {
                            r: color.r * ACCENT_HOVER_FACTOR,
                            g: color.g * ACCENT_HOVER_FACTOR,
                            b: color.b * ACCENT_HOVER_FACTOR,
                            ..color
                        }
                    })
                })
            }),
        ButtonStyle::Outline => control
            .border_color(theme::border())
            .bg(theme::surface_2())
            .text_color(theme::text())
            .when(enabled, |v| v.hover(|s| s.bg(theme::surface_3()))),
        ButtonStyle::Link => control
            .h_auto()
            .px_0()
            .text_color(theme::accent())
            .when(enabled, |v| v.hover(|s| s.underline())),
        ButtonStyle::Danger => control
            .px_2()
            .bg(Rgba {
                a: 0.1,
                ..gpui::rgb(ERROR_FILL)
            })
            .border_color(Rgba {
                a: 0.3,
                ..gpui::rgb(ERROR_FILL)
            })
            .text_color(gpui::rgb(ERROR_TEXT))
            .when(enabled, |v| {
                v.hover(|s| {
                    s.bg(Rgba {
                        a: 0.2,
                        ..gpui::rgb(ERROR_FILL)
                    })
                })
            }),
    };
    let label = label.into();
    let icon = match label.as_str() {
        "Back" => Some("left"),
        "Rescan" => Some("refresh"),
        "Add folder" => Some("plus"),
        _ => None,
    };
    control
        .when(enabled, |v| {
            v.tab_index(0)
                .cursor_pointer()
                .active(|s| s.opacity(0.78))
                .focus(|s| s.border_2().border_color(theme::text()))
                .on_click(cx.listener(move |view, _, window, cx| action(view, window, cx)))
        })
        .when(!enabled, |v| v.opacity(0.5))
        .when_some(icon, |v, icon| v.child(symbol(icon, 16., theme::text())))
        .child(label)
}

fn mark(size: f32) -> Div {
    div().relative().size(px(size)).overflow_hidden().child(
        svg()
            .path("logo-mark")
            .absolute()
            .left(px(size / 12.))
            .w(px(size * 86. / 24.))
            .h(px(size))
            .text_color(theme::accent()),
    )
}
pub(super) fn brand() -> Div {
    // LoomBrandLockup uses the same two paths as the horizontal logo, stacked.
    div()
        .w(px(108.))
        .h(px(80.))
        .flex()
        .flex_col()
        .items_center()
        .child(mark(52.))
        .child(
            div()
                .relative()
                .w(px(98.))
                .h(px(25.))
                .overflow_hidden()
                .child(
                    svg()
                        .path("logo-word")
                        .absolute()
                        .left(px(-41.3))
                        .top(px(-8.3))
                        .w(px(142.3))
                        .h(px(39.7))
                        .text_color(theme::text()),
                ),
        )
}
pub(super) fn loader(size: f32) -> Div {
    div()
        .relative()
        .size(px(size * 1.12 + 2.))
        .flex_shrink_0()
        .flex()
        .items_center()
        .justify_center()
        .child(
            div().with_animation(
                "loom-loader",
                Animation::new(Duration::from_millis(1250))
                    .repeat()
                    .with_easing(bounce(ease_in_out)),
                move |v, t| {
                    v.relative()
                        .left(px(2. * t))
                        .opacity(0.65 + 0.35 * t)
                        .child(mark(size * (0.92 + 0.16 * t)))
                },
            ),
        )
}
pub(super) fn tab(event: &KeyDownEvent, window: &mut Window, cx: &mut App) -> bool {
    if event.keystroke.key != "tab" || event.keystroke.modifiers.secondary() {
        return false;
    }
    if event.keystroke.modifiers.shift {
        window.focus_prev();
    } else {
        window.focus_next();
    }
    cx.stop_propagation();
    true
}

// TextField owns selection, IME, clipboard and pointer handling. Its public
// Render API type-erases its Div. Refine that root for these forms only, and
// retain the original element if a future TextField changes its root type.
#[derive(Clone, Copy)]
pub(super) enum InputStyle {
    Address,
    Profile,
    Password,
    Path,
    Provider,
}
#[derive(Clone)]
pub(super) struct FormField {
    model: Entity<TextField>,
    view: Entity<FieldView>,
}
pub(super) struct FieldView {
    model: Entity<TextField>,
    style: InputStyle,
    _changes: Subscription,
}
impl FormField {
    pub(super) fn new(model: Entity<TextField>, style: InputStyle, cx: &mut gpui::App) -> Self {
        let view = cx.new(|cx| {
            let changes = cx.observe(&model, |_, _, cx| cx.notify());
            FieldView {
                model: model.clone(),
                style,
                _changes: changes,
            }
        });
        Self { model, view }
    }
}
impl std::ops::Deref for FormField {
    type Target = Entity<TextField>;
    fn deref(&self) -> &Self::Target {
        &self.model
    }
}
impl IntoElement for FormField {
    type Element = Entity<FieldView>;
    fn into_element(self) -> Self::Element {
        self.view
    }
}
impl Render for FieldView {
    fn render(&mut self, window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let mut rendered = self
            .model
            .update(cx, |f, cx| f.render(window, cx).into_any_element());
        if let Some(root) = rendered.downcast_mut::<Stateful<Div>>() {
            let original = std::mem::replace(root, div().id("form-field"));
            let address = matches!(self.style, InputStyle::Address);
            let profile = matches!(self.style, InputStyle::Profile | InputStyle::Password);
            let secret = matches!(self.style, InputStyle::Password | InputStyle::Provider);
            *root = original
                .h(px(if address {
                    48.
                } else if profile {
                    42.
                } else {
                    38.
                }))
                .px(px(if address { 16. } else { 12. }))
                .when(secret, |v| v.pr(px(44.)))
                .rounded(px(if address { 12. } else { 8. }))
                .border_color(if profile {
                    theme::surface_3()
                } else {
                    theme::border()
                })
                .bg(if address {
                    theme::bg()
                } else {
                    theme::surface_2()
                })
                .focus(move |s| {
                    let s = s.border_color(theme::accent());
                    if address { s.border_2() } else { s }
                });
        }
        rendered
    }
}

#[derive(Clone, Copy, Default, Deserialize, PartialEq)]
#[serde(rename_all = "lowercase")]
enum Step {
    #[default]
    Account,
    Profile,
    Resume,
    Libraries,
    Metadata,
    Ready,
}
#[derive(Deserialize)]
struct Root {
    id: SharedString,
    path: SharedString,
    kind: SharedString,
    state: SharedString,
    message: Option<SharedString>,
}
#[derive(Deserialize)]
struct Folder {
    name: SharedString,
    path: SharedString,
}
#[derive(Deserialize)]
struct Listing {
    path: SharedString,
    parent: Option<SharedString>,
    directories: Vec<Folder>,
}
#[derive(Deserialize)]
struct Unavailable {
    path: SharedString,
    kind: SharedString,
}
#[derive(Deserialize)]
struct ProviderResult {
    text: SharedString,
    error: bool,
}
#[derive(Default, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct SetupState {
    ready: bool,
    step: Step,
    ack: usize,
    requires_claim: bool,
    busy: bool,
    can_browse: bool,
    shelf_scope: SharedString,
    server_name: SharedString,
    title: SharedString,
    copy: SharedString,
    error: SharedString,
    notice: SharedString,
    operation: SharedString,
    progress: SharedString,
    summary: Vec<(SharedString, SharedString)>,
    unavailable: Option<Unavailable>,
    listing: Option<Listing>,
    roots: Vec<Root>,
    configured: Vec<String>,
    field_errors: BTreeMap<String, SharedString>,
    results: BTreeMap<String, ProviderResult>,
}
pub enum SetupAction {
    Submit(Value),
    Hosted,
}

#[derive(Clone, Copy, PartialEq)]
enum LibraryPage {
    Types,
    Folders,
    Review,
}
struct Avatars {
    thumbs: Vec<ImageSource>,
    preview: ImageSource,
}
impl Avatars {
    fn load(avatar: usize, color: usize) -> Self {
        Self {
            thumbs: AVATARS
                .iter()
                .map(|s| profile_avatar::image_sized(s, COLORS[color], 168))
                .collect(),
            preview: profile_avatar::image_sized(AVATARS[avatar], COLORS[color], 480),
        }
    }
}
pub struct Setup {
    model: SetupState,
    local: bool,
    focus: FocusHandle,
    focus_page: bool,
    initial_account: bool,
    hovered_avatar: Option<usize>,
    scroll: ScrollHandle,
    name: FormField,
    server: FormField,
    password: FormField,
    confirmation: FormField,
    claim: FormField,
    folder: FormField,
    query: FormField,
    keys: Vec<FormField>,
    _changes: Vec<Subscription>,
    visible: [bool; 6],
    avatar: usize,
    color: usize,
    avatars: Option<Avatars>,
    page: LibraryPage,
    selected: [bool; TYPES.len()],
    shelf_key: Option<String>,
    shelf_roots: Vec<Root>,
    saving_shelf: bool,
    scan_on_finish: bool,
    edit_folder: Option<usize>,
    confirm_remove: Option<SharedString>,
    confirm_empty: bool,
    picking: bool,
    feedback: SharedString,
    pending: bool,
    request: usize,
}
impl EventEmitter<SetupAction> for Setup {}
impl Setup {
    pub fn new(model: SetupState, local: bool, cx: &mut Context<Self>) -> Self {
        let field = |placeholder, secret, style, cx: &mut Context<Self>| {
            let model = cx.new(|cx| {
                let field = TextField::new("", placeholder, cx);
                if secret { field.masked() } else { field }
            });
            FormField::new(model, style, cx)
        };
        let name = field("Name", false, InputStyle::Profile, cx);
        let server = FormField::new(
            cx.new(|cx| TextField::new(model.server_name.to_string(), "e.g. Living room", cx)),
            InputStyle::Profile,
            cx,
        );
        let password = field("At least 8 characters", true, InputStyle::Password, cx);
        let confirmation = field("Repeat the password", true, InputStyle::Password, cx);
        let claim = field("Server claim key", true, InputStyle::Profile, cx);
        let folder = field("Full path on the server", false, InputStyle::Path, cx);
        let query = field("Search folders", false, InputStyle::Path, cx);
        let changes = [&name, &password, &confirmation, &claim, &folder]
            .into_iter()
            .map(|field| cx.observe(field, |_, _, cx| cx.notify()))
            .collect();
        let keys = PROVIDERS
            .iter()
            .map(|provider| field(provider.placeholder, true, InputStyle::Provider, cx))
            .collect();
        let avatars = (model.ready && matches!(model.step, Step::Profile | Step::Account))
            .then(|| Avatars::load(0, 0));
        let mut view = Self {
            model,
            local,
            focus: cx.focus_handle(),
            focus_page: true,
            initial_account: true,
            hovered_avatar: None,
            scroll: ScrollHandle::new(),
            name,
            server,
            password,
            confirmation,
            claim,
            folder,
            query,
            keys,
            _changes: changes,
            visible: [false; 6],
            avatar: 0,
            color: 0,
            avatars,
            page: LibraryPage::Types,
            selected: std::array::from_fn(|i| i < 2),
            shelf_key: None,
            shelf_roots: Vec::new(),
            saving_shelf: false,
            scan_on_finish: true,
            edit_folder: None,
            confirm_remove: None,
            confirm_empty: false,
            picking: false,
            feedback: SharedString::default(),
            pending: false,
            request: 0,
        };
        view.sync_shelves(cx);
        view.include_existing();
        view
    }
    fn roots(&self) -> impl Iterator<Item = &Root> {
        self.model.roots.iter().chain(&self.shelf_roots)
    }
    fn include_existing(&mut self) {
        for (i, kind) in TYPES.iter().enumerate() {
            let has_folders = self.roots().any(|r| r.kind.as_str() == kind.kind);
            self.selected[i] = (self.selected[i] || has_folders)
                && (kind.shelf.is_none() || self.shelf_key.is_some());
        }
    }
    fn replace_shelves(&mut self, prefs: Preferences) {
        self.shelf_roots.clear();
        for ty in &TYPES {
            let Some(paths) = ty.shelf.and_then(|kind| prefs.roots.get(&kind)) else {
                continue;
            };
            for path in paths {
                let Some(path) = path.to_str() else { continue };
                let path = SharedString::new(path);
                self.shelf_roots.push(Root {
                    id: path.clone(),
                    path,
                    kind: ty.kind.into(),
                    state: "On this computer".into(),
                    message: None,
                });
            }
        }
        self.include_existing();
    }
    fn sync_shelves(&mut self, cx: &mut Context<Self>) {
        let key = (self.local && !self.model.shelf_scope.is_empty())
            .then(|| shelves::preference_key(self.model.shelf_scope.as_str()));
        if self.shelf_key == key {
            return;
        }
        self.shelf_key = key.clone();
        self.shelf_roots.clear();
        self.saving_shelf = false;
        let Some(key) = key else { return };
        self.saving_shelf = true;
        let worker = cx.background_executor().spawn(async move {
            let prefs = shelves::read_preferences(&key);
            (key, prefs)
        });
        cx.spawn(async move |view, cx| {
            let (key, result) = worker.await;
            let _ = view.update(cx, |v, cx| {
                if v.shelf_key.as_ref() != Some(&key) {
                    return;
                }
                v.saving_shelf = false;
                match result {
                    Ok(prefs) => v.replace_shelves(prefs),
                    Err(e) => v.model.error = e.to_string().into(),
                }
                cx.notify();
            });
        })
        .detach();
    }
    fn save_shelf_folder(
        &mut self,
        kind: Kind,
        path: PathBuf,
        remove: bool,
        cx: &mut Context<Self>,
    ) {
        if self.busy() {
            return;
        }
        let Some(key) = self.shelf_key.clone() else {
            return;
        };
        self.saving_shelf = true;
        let worker = cx.background_executor().spawn(async move {
            let result = shelves::write_preferences(&key, |prefs| {
                let paths = prefs.roots.entry(kind).or_default();
                if remove {
                    paths.retain(|entry| entry != &path);
                } else {
                    ensure!(path.is_absolute(), "Enter a full folder path.");
                    let path = path
                        .canonicalize()
                        .context("The selected folder is unavailable.")?;
                    ensure!(path.is_dir(), "Choose a media folder.");
                    if !paths.contains(&path) {
                        ensure!(
                            paths.len() < 128,
                            "This shelf has reached its folder limit."
                        );
                        paths.push(path);
                    }
                }
                Ok(())
            });
            (key, result)
        });
        cx.spawn(async move |view, cx| {
            let (key, result) = worker.await;
            let _ = view.update(cx, |v, cx| {
                if v.shelf_key.as_ref() != Some(&key) {
                    return;
                }
                v.saving_shelf = false;
                match result {
                    Ok(prefs) => {
                        v.replace_shelves(prefs);
                        v.edit_folder = None;
                        v.feedback = SharedString::default();
                        v.reset_focus();
                    }
                    Err(e) => v.model.error = format!("{e:#}").into(),
                }
                cx.notify();
            });
        })
        .detach();
        cx.notify();
    }
    fn finish_libraries(&mut self, cx: &mut Context<Self>) {
        if self.busy() {
            return;
        }
        if !self.scan_on_finish || self.shelf_roots.is_empty() {
            self.advance(cx);
            return;
        }
        let Some(key) = self.shelf_key.clone() else {
            return;
        };
        self.saving_shelf = true;
        self.feedback = "Scanning your folders…".into();
        let worker = cx.background_executor().spawn(async move {
            let result = shelves::read_preferences(&key).and_then(|prefs| {
                for (kind, paths) in prefs.roots {
                    for path in paths {
                        // Release each folder's index before scanning the next one.
                        let never = std::sync::atomic::AtomicBool::new(false);
                        let (_, errors) = shelves::scan(vec![path], kind, &never, &[]);
                        if let Some((folder, error)) = errors.first() {
                            anyhow::bail!("{}: {error}", folder.display());
                        }
                    }
                }
                Ok(())
            });
            (key, result)
        });
        cx.spawn(async move |view, cx| {
            let (key, result) = worker.await;
            let _ = view.update(cx, |v, cx| {
                if v.shelf_key.as_ref() != Some(&key) {
                    return;
                }
                v.saving_shelf = false;
                match result {
                    Ok(()) => v.advance(cx),
                    Err(e) => v.model.error = format!("{e:#}").into(),
                }
                cx.notify();
            });
        })
        .detach();
        cx.notify();
    }
    pub fn focus(&self, window: &mut Window) {
        self.focus.focus(window);
    }
    fn reset_focus(&mut self) {
        self.focus_page = true;
        self.scroll.set_offset(gpui::point(px(0.), px(0.)));
    }
    pub fn update_state(&mut self, model: SetupState, cx: &mut Context<Self>) {
        if !self.model.ready && model.ready && self.server.read(cx).value().is_empty() {
            self.server.update(cx, |field, cx| {
                field.set_value(model.server_name.as_str(), cx)
            });
        }
        if model.ready && (!self.model.ready || self.model.step != model.step) {
            self.reset_focus();
            self.confirm_empty = false;
            self.edit_folder = None;
            self.confirm_remove = None;
            self.feedback = SharedString::default();
            if model.step == Step::Libraries && self.model.step == Step::Metadata {
                self.page = LibraryPage::Review;
            }
            for field in [&self.password, &self.confirmation, &self.claim]
                .into_iter()
                .chain(self.keys.iter())
            {
                field.update(cx, |f, cx| f.set_value("", cx));
            }
            // Unmasked secrets must not remain visible when returning to this step.
            for i in 0..self.visible.len() {
                if self.visible[i] {
                    self.toggle_visibility(i, cx);
                }
            }
            if matches!(model.step, Step::Account | Step::Profile) {
                if self.avatars.is_none() {
                    self.avatars = Some(Avatars::load(self.avatar, self.color));
                }
            } else {
                self.avatars = None;
            }
        }
        if model.notice.as_str() == "Folder added." && self.model.notice != model.notice {
            self.edit_folder = None;
            self.folder.update(cx, |f, cx| f.set_value("", cx));
            self.reset_focus();
        }
        if model.ack == self.request {
            self.pending = false;
        }
        self.model = model;
        self.sync_shelves(cx);
        self.include_existing();
        cx.notify();
    }
    fn busy(&self) -> bool {
        self.saving_shelf || self.picking || self.pending || self.model.busy
    }
    fn dispatch(&mut self, mut detail: Value, cx: &mut Context<Self>) {
        if self.busy() {
            return;
        }
        self.feedback = SharedString::default();
        self.request = self.request.wrapping_add(1);
        detail["request"] = json!(self.request);
        self.pending = true;
        let request = self.request;
        cx.emit(SetupAction::Submit(detail));
        let timer = cx.background_executor().timer(Duration::from_secs(5));
        cx.spawn(async move |view, cx| {
            timer.await;
            let _ = view.update(cx, |view, cx| {
                if view.pending && view.request == request {
                    view.pending = false;
                    view.feedback =
                        "Server setup did not answer. Open server setup to continue.".into();
                    cx.notify();
                }
            });
        })
        .detach();
        cx.notify();
    }
    fn action(&mut self, action: &str, cx: &mut Context<Self>) {
        self.dispatch(json!({"action":action}), cx);
    }
    fn button(
        &self,
        id: impl Into<ElementId>,
        label: impl Into<SharedString>,
        style: ButtonStyle,
        enabled: bool,
        cx: &mut Context<Self>,
        action: impl Fn(&mut Self, &mut Window, &mut Context<Self>) + 'static,
    ) -> Stateful<Div> {
        button(id, label, style, enabled && !self.busy(), cx, action)
    }
    fn field(label: &'static str, input: &FormField) -> Div {
        div()
            .min_w_0()
            .flex()
            .flex_col()
            .gap(px(6.))
            .child(muted(label, 12.).font_weight(FontWeight::SEMIBOLD))
            .child(input.clone())
    }
    fn toggle_visibility(&mut self, index: usize, cx: &mut Context<Self>) {
        let (field, hint) = match index {
            0 => (&self.password, "At least 8 characters"),
            1 => (&self.confirmation, "Repeat the password"),
            _ => (&self.keys[index - 2], PROVIDERS[index - 2].placeholder),
        };
        self.visible[index] = !self.visible[index];
        field.update(cx, |f, cx| {
            let new = TextField::new(f.value(), hint, cx);
            *f = if self.visible[index] {
                new
            } else {
                new.masked()
            };
            cx.notify();
        });
        cx.notify();
    }
    fn secret(&self, field: &FormField, index: usize, cx: &mut Context<Self>) -> Div {
        let shown = self.visible[index];
        div().relative().w_full().child(field.clone()).child(
            self.button(
                ("visibility", index),
                "",
                ButtonStyle::Link,
                true,
                cx,
                move |v, _, cx| v.toggle_visibility(index, cx),
            )
            .absolute()
            .right(px(4.))
            .top(px(if index < 2 { 6. } else { 4. }))
            .size(px(30.))
            .rounded_md()
            .tooltip(crate::shell::hint(if shown {
                "Hide password or API key"
            } else {
                "Show password or API key"
            }))
            .hover(|s| s.bg(theme::surface_3()))
            .child(symbol(
                if shown { "eye-off" } else { "watched" },
                16.,
                theme::muted(),
            )),
        )
    }
    fn hosted(&self, cx: &mut Context<Self>) -> Stateful<Div> {
        // A bridge timeout releases the button along with the other actions.
        button(
            "open-hosted",
            "Open server setup",
            ButtonStyle::Link,
            !self.busy(),
            cx,
            |_, _, cx| cx.emit(SetupAction::Hosted),
        )
    }
    fn errors(&self) -> Div {
        div()
            .flex()
            .flex_col()
            .gap_2()
            .when(!self.model.error.is_empty(), |v| {
                v.child(message(self.model.error.clone(), true))
            })
            .when(!self.feedback.is_empty(), |v| {
                v.child(message(self.feedback.clone(), false))
            })
            .when(!self.model.notice.is_empty(), |v| {
                v.child(message(self.model.notice.clone(), false))
            })
    }
    fn submit_owner(&mut self, cx: &mut Context<Self>) {
        if self.busy() {
            return;
        }
        let action = match self.model.step {
            Step::Account => "owner",
            Step::Profile => "profile",
            Step::Resume => "resume",
            _ => return,
        };
        self.dispatch(json!({"action":action,"name":self.name.read(cx).value(),"server":self.server.read(cx).value(),
            "password":self.password.read(cx).value(),"confirmation":self.confirmation.read(cx).value(),"claim":self.claim.read(cx).value(),
            "avatar":AVATARS[self.avatar],"color":COLORS[self.color]}),cx);
    }
    fn account(&self, narrow: bool, cx: &mut Context<Self>) -> Div {
        let resume = self.model.step == Step::Resume;
        let profile = self.model.step == Step::Profile;
        let pwd = self.password.read(cx).value();
        let confirm = self.confirmation.read(cx).value();
        let len = pwd.encode_utf16().count();
        let valid = profile
            || if resume {
                !pwd.is_empty()
            } else {
                !self.name.read(cx).value().trim().is_empty()
                    && (8..=256).contains(&len)
                    && pwd == confirm
                    && (!self.model.requires_claim
                        || !self.claim.read(cx).value().trim().is_empty())
            };
        let hint = if !pwd.is_empty() && len < 8 {
            Some("The administrator password needs at least 8 characters.")
        } else if !confirm.is_empty() && pwd != confirm {
            Some("Both administrator passwords must match.")
        } else {
            None
        };
        let mut form=div().w_full().max_w(px(360.)).flex().flex_col().gap_5()
            .child(heading(if resume {"Sign in to continue setup"} else {"Set up your profile"},24.).font_weight(FontWeight::BOLD))
            .child(muted(if resume {"Setup already created your owner account on this server. Sign in to pick up where you left off."}
                else {"Name it and pick a look. You can change this anytime in Settings."},14.).mt(px(-8.)));
        if !profile {
            form = form.child(Self::field(
                if resume {
                    "Account name"
                } else {
                    "PROFILE NAME"
                },
                &self.name,
            ));
        }
        if let Some(avatars) = &self.avatars {
            let mut grid = div().grid().grid_cols(4).gap_2();
            for (i, source) in avatars.thumbs.iter().enumerate() {
                let hovered = self.hovered_avatar == Some(i);
                grid = grid.child(
                    div()
                        .id(("profile-avatar", i))
                        .relative()
                        .tooltip(crate::shell::hint(AVATARS[i]))
                        .on_hover(cx.listener(move |v, over, _, cx| {
                            if *over {
                                v.hovered_avatar = Some(i);
                            } else if v.hovered_avatar == Some(i) {
                                v.hovered_avatar = None;
                            }
                            cx.notify();
                        }))
                        .h(px(84.))
                        .w_full()
                        .rounded_full()
                        .border_2()
                        .border_color(if self.avatar == i {
                            theme::accent()
                        } else {
                            Rgba::default()
                        })
                        .when(!self.busy(), |v| {
                            v.tab_index(0)
                                .cursor_pointer()
                                .hover(|s| s.border_color(theme::muted()))
                                .focus(|s| s.border_color(theme::text()))
                                .on_click(cx.listener(move |v, _, _, cx| {
                                    v.avatar = i;
                                    if let Some(images) = &mut v.avatars {
                                        images.preview = profile_avatar::image_sized(
                                            AVATARS[i],
                                            COLORS[v.color],
                                            480,
                                        );
                                    }
                                    cx.notify();
                                }))
                        })
                        .child(
                            img(source.clone())
                                .size_full()
                                .rounded_full()
                                .object_fit(ObjectFit::Cover)
                                .with_animation(
                                    ("avatar-hover", hovered as usize),
                                    Animation::new(Duration::from_millis(150))
                                        .with_easing(ease_in_out),
                                    move |image, t| {
                                        if hovered {
                                            image
                                                .absolute()
                                                .inset(px(-2. * t))
                                                .size(px(80. + 4. * t))
                                        } else {
                                            image
                                        }
                                    },
                                ),
                        ),
                );
            }
            let mut colors = div().flex().flex_wrap().gap_2();
            for (i, color) in COLORS.iter().enumerate() {
                let swatch =
                    u32::from_str_radix(&profile_avatar::color_hex(color)[1..], 16).unwrap();
                colors = colors.child(
                    div()
                        .id(("profile-color", i))
                        .tooltip(crate::shell::hint(COLORS[i]))
                        .size(px(32.))
                        .rounded_full()
                        .flex()
                        .items_center()
                        .justify_center()
                        .bg(gpui::rgb(swatch))
                        .border_2()
                        .border_color(if self.color == i {
                            theme::text()
                        } else {
                            Rgba::default()
                        })
                        .when(!self.busy(), |v| {
                            v.tab_index(0)
                                .cursor_pointer()
                                .hover(|s| s.border_color(theme::muted()))
                                .focus(|s| s.border_color(theme::text()))
                                .on_click(cx.listener(move |v, _, _, cx| {
                                    v.color = i;
                                    v.avatars = Some(Avatars::load(v.avatar, i));
                                    cx.notify();
                                }))
                        })
                        .when(self.color == i, |v| {
                            v.child(symbol("check", 16., theme::text()))
                        }),
                );
            }
            form = form
                .child(div().child(muted("AVATAR", 12.).mb(px(6.))).child(grid))
                .child(div().child(muted("COLOR", 12.).mb(px(6.))).child(colors));
        }
        if !profile {
            if !resume {
                form = form.child(Self::field("Server name", &self.server));
            }
            let mut passwords = div().flex().flex_col().gap_3();
            if !resume {
                passwords = passwords
                    .rounded_lg()
                    .border_1()
                    .border_color(theme::surface_3())
                    .p_3()
                    .child(
                        muted(
                            "This password protects server administration and remote clients.",
                            12.,
                        )
                        .line_height(px(20.)),
                    );
            }
            passwords = passwords.child(
                div()
                    .child(
                        muted(
                            if resume {
                                "Password"
                            } else {
                                "Administrator password"
                            },
                            12.,
                        )
                        .mb_1(),
                    )
                    .child(self.secret(&self.password, 0, cx)),
            );
            if !resume {
                passwords = passwords
                    .child(
                        div()
                            .child(muted("Confirm administrator password", 12.).mb_1())
                            .child(self.secret(&self.confirmation, 1, cx)),
                    )
                    .when_some(hint, |v, s| {
                        v.child(muted(s, 12.).text_color(theme::error()))
                    });
            }
            form = form.child(passwords);
            if self.model.requires_claim && !resume {
                form = form
                    .child(Self::field("Bootstrap secret", &self.claim))
                    .child(muted(
                        "Enter the claim secret configured by the server operator.",
                        12.,
                    ));
            }
            for error in self.model.field_errors.values() {
                form = form.child(message(error.clone(), true));
            }
        }
        form = form.child(self.errors()).child(self.hosted(cx));
        let body = div()
            .mx_auto()
            .w_full()
            .max_w(px(720.))
            .flex()
            .justify_between()
            .gap_10()
            .when(narrow, |v| v.flex_col_reverse().items_center())
            .child(form)
            .when_some(self.avatars.as_ref(), |v, images| {
                v.child(
                    img(images.preview.clone())
                        .size(px(if narrow { 140. } else { 240. }))
                        .flex_shrink_0()
                        .rounded_full()
                        .object_fit(ObjectFit::Cover),
                )
            });
        div()
            .min_h_full()
            .flex()
            .flex_col()
            .child(
                div()
                    .flex()
                    .items_center()
                    .justify_between()
                    .min_h(px(112.))
                    .px_6()
                    .pt(px(56.))
                    .pb_6()
                    .child(
                        self.button(
                            "owner-back",
                            if profile { "Set up later" } else { "Back" },
                            ButtonStyle::Outline,
                            true,
                            cx,
                            move |v, window, cx| {
                                if profile {
                                    v.action("skip-profile", cx);
                                } else {
                                    crate::connections::back_to_choices(window, cx);
                                }
                            },
                        )
                        .h(px(36.)),
                    )
                    .child(
                        self.button(
                            "save-owner",
                            if self.busy() {
                                "Saving…"
                            } else if resume {
                                "Sign in"
                            } else {
                                "Save and continue"
                            },
                            ButtonStyle::Primary,
                            valid,
                            cx,
                            |v, _, cx| v.submit_owner(cx),
                        )
                        .h(px(36.)),
                    ),
            )
            .child(
                div()
                    .px_8()
                    .pb_10()
                    .flex_1()
                    .flex()
                    .items_center()
                    .child(body),
            )
    }
    fn library_page(&mut self, page: LibraryPage, cx: &mut Context<Self>) {
        self.page = page;
        self.confirm_remove = None;
        self.confirm_empty = false;
        self.feedback = SharedString::default();
        self.reset_focus();
        cx.notify();
    }
    fn choose_types(&self, columns: u16, cx: &mut Context<Self>) -> Div {
        let mut grid = div().mt_5().grid().grid_cols(columns).gap_3();
        for (i, kind) in TYPES.iter().enumerate() {
            if kind.shelf.is_some() && self.shelf_key.is_none() {
                continue;
            }
            let selected = self.selected[i];
            let control = tile(("library-kind", i), selected)
                .min_h(px(112.))
                .gap_3()
                .when(!self.busy(), |v| {
                    v.on_click(cx.listener(move |v, _, _, cx| {
                        if v.selected[i]
                            && v.roots().any(|root| root.kind.as_str() == TYPES[i].kind)
                        {
                            v.feedback =
                                "Remove this library's folders before deselecting it.".into();
                        } else {
                            v.selected[i] = !v.selected[i];
                            v.feedback = SharedString::default();
                        }
                        cx.notify();
                    }))
                })
                .child(
                    div()
                        .size(px(40.))
                        .flex_shrink_0()
                        .flex()
                        .items_center()
                        .justify_center()
                        .rounded_xl()
                        .bg(if selected {
                            theme::accent()
                        } else {
                            theme::surface_3()
                        })
                        .child(symbol(
                            if selected {
                                kind.active_icon
                            } else {
                                kind.icon
                            },
                            20.,
                            if selected {
                                theme::accent_foreground()
                            } else {
                                theme::muted()
                            },
                        )),
                )
                .child(
                    div()
                        .min_w_0()
                        .flex_1()
                        .child(
                            div()
                                .flex()
                                .items_center()
                                .justify_between()
                                .gap_2()
                                .child(heading(kind.label, 14.))
                                .when(selected, |v| v.child(symbol("check", 16., theme::accent()))),
                        )
                        .child(muted(kind.description, 12.).mt_1().line_height(px(20.)))
                        .child(muted(kind.formats, 11.).mt_2().opacity(0.75)),
                );
            grid = grid.child(control);
        }
        div()
            .child(
                div()
                    .flex()
                    .items_center()
                    .gap_2()
                    .flex_wrap()
                    .child(
                        muted("QUICK PICKS", 12.)
                            .font_weight(FontWeight::SEMIBOLD)
                            .mr_1(),
                    )
                    .children(
                        [
                            ("Video", std::array::from_fn(|i| i < 3)),
                            (
                                "Listen and read",
                                std::array::from_fn(|i| (4..8).contains(&i)),
                            ),
                            ("Everything", [true; TYPES.len()]),
                        ]
                        .into_iter()
                        .filter(|(label, _)| {
                            *label != "Listen and read" || self.shelf_key.is_some()
                        })
                        .map(|(label, picks)| {
                            self.button(
                                label,
                                label,
                                ButtonStyle::Outline,
                                true,
                                cx,
                                move |v, _, cx| {
                                    v.selected = picks;
                                    v.include_existing();
                                    v.feedback = SharedString::default();
                                    cx.notify();
                                },
                            )
                            .h(px(36.))
                            .px_3()
                        }),
                    ),
            )
            .child(grid)
    }
    fn start_folder(&mut self, index: usize, pick: bool, cx: &mut Context<Self>) {
        if self.busy() {
            return;
        }
        self.edit_folder = Some(index);
        self.folder.update(cx, |f, cx| f.set_value("", cx));
        self.query.update(cx, |f, cx| f.set_value("", cx));
        self.model.listing = None;
        self.model.unavailable = None;
        self.model.error = SharedString::default();
        self.model.notice = SharedString::default();
        self.feedback = SharedString::default();
        self.reset_focus();
        if self.local && pick {
            self.pick_folder(true, cx);
        }
        cx.notify();
    }
    fn pick_folder(&mut self, add: bool, cx: &mut Context<Self>) {
        if !self.local || self.busy() {
            return;
        }
        self.picking = true;
        let picker = cx.prompt_for_paths(PathPromptOptions {
            files: false,
            directories: true,
            multiple: false,
            prompt: Some("Choose a library folder".into()),
        });
        cx.spawn(async move |view, cx| {
            let result = picker.await;
            let _ = view.update(cx, |v, cx| {
                v.picking = false;
                if v.model.step != Step::Libraries || v.edit_folder.is_none() {
                    return;
                }
                match result {
                    Ok(Ok(Some(paths))) if !paths.is_empty() => {
                        if let Some(path) = paths[0].to_str() {
                            v.folder.update(cx, |f, cx| f.set_value(path, cx));
                            if add {
                                v.add_folder(false, cx);
                            }
                        } else {
                            v.feedback = "This folder path cannot be sent to the server.".into();
                        }
                    }
                    Ok(Err(e)) => v.model.error = e.to_string().into(),
                    _ => {
                        if add {
                            v.edit_folder = None;
                            v.reset_focus();
                        }
                        v.feedback = "No folder was selected. Your choices are still here.".into();
                    }
                }
                cx.notify();
            });
        })
        .detach();
        cx.notify();
    }
    fn add_folder(&mut self, keep: bool, cx: &mut Context<Self>) {
        if let Some(index) = self.edit_folder {
            if let Some(kind) = TYPES[index].shelf {
                self.save_shelf_folder(
                    kind,
                    PathBuf::from(self.folder.read(cx).value().trim()),
                    false,
                    cx,
                );
                return;
            }
            self.dispatch(
                json!({"action":if keep{"keep-folder"}else{"add-folder"},"kind":TYPES[index].kind,
                "path":self.folder.read(cx).value()}),
                cx,
            );
        }
    }
    fn close_folder(&mut self, cx: &mut Context<Self>) {
        if self.busy() {
            return;
        }
        self.edit_folder = None;
        self.reset_focus();
        self.action("dismiss-folder", cx);
    }
    fn browse(&mut self, path: &str, cx: &mut Context<Self>) {
        self.query.update(cx, |f, cx| f.set_value("", cx));
        self.dispatch(json!({"action":"browse","path":path}), cx);
    }
    fn search_folders(&mut self, cx: &mut Context<Self>) {
        let query = self.query.read(cx).value().trim();
        if query.is_empty() {
            let path = self
                .model
                .listing
                .as_ref()
                .map(|l| l.path.clone())
                .unwrap_or_default();
            self.browse(path.as_str(), cx);
        } else {
            self.dispatch(json!({"action":"search-folders","query":query}), cx);
        }
    }
    fn folder_editor(&self, index: usize, cx: &mut Context<Self>) -> Div {
        let path = self.folder.read(cx).value().trim();
        let keep = self
            .model
            .unavailable
            .as_ref()
            .is_some_and(|r| r.path.as_str() == path && r.kind.as_str() == TYPES[index].kind);
        let has_path = !path.is_empty();
        let mut body = div()
            .w_full()
            .max_w(px(520.))
            .mx_auto()
            .rounded_2xl()
            .border_1()
            .border_color(theme::border())
            .bg(theme::surface())
            .p_6()
            .flex()
            .flex_col()
            .gap_4()
            .child(heading(
                format!("Add a folder to {}", TYPES[index].label),
                18.,
            ))
            .child(Self::field("Folder path", &self.folder))
            .child(muted(
                "Use a local folder or a mounted network share on the server.",
                12.,
            ));
        if self.local || self.model.can_browse {
            body = body.child(div().flex().child(self.button(
                "browse-folder",
                if self.local {
                    "Browse device"
                } else {
                    "Browse server"
                },
                ButtonStyle::Outline,
                true,
                cx,
                |v, _, cx| {
                    if v.local {
                        v.pick_folder(false, cx);
                    } else {
                        let path = v.folder.read(cx).value().trim().to_owned();
                        v.browse(&path, cx);
                    }
                },
            )));
        }
        if let Some(listing) = &self.model.listing {
            let mut list = div()
                .id("directory-list")
                .max_h(px(192.))
                .overflow_y_scroll().restrict_scroll_axis();
            for (i, dir) in listing.directories.iter().enumerate() {
                let path = dir.path.clone();
                list = list.child(
                    self.button(
                        ("directory", i),
                        dir.name.clone(),
                        ButtonStyle::Outline,
                        true,
                        cx,
                        move |v, _, cx| v.browse(path.as_str(), cx),
                    )
                    .w_full()
                    .justify_start()
                    .h(px(36.)),
                );
            }
            if listing.directories.is_empty() {
                list = list.child(muted("No folders found here.", 12.).p_3());
            }
            let parent = listing.parent.clone();
            let selected = listing.path.clone();
            body = body.child(
                div()
                    .flex()
                    .flex_col()
                    .gap_2()
                    .child(muted(listing.path.clone(), 14.).truncate())
                    .child(
                        div()
                            .flex()
                            .gap_2()
                            .child(div().flex_1().min_w_0().child(self.query.clone()))
                            .child(self.button(
                                "search-folders",
                                "Search",
                                ButtonStyle::Outline,
                                true,
                                cx,
                                |v, _, cx| v.search_folders(cx),
                            )),
                    )
                    .child(list)
                    .child(
                        div()
                            .flex()
                            .gap_2()
                            .child(self.button(
                                "parent-folder",
                                "Up",
                                ButtonStyle::Outline,
                                parent.is_some(),
                                cx,
                                move |v, _, cx| {
                                    if let Some(path) = &parent {
                                        v.browse(path.as_str(), cx);
                                    }
                                },
                            ))
                            .child(self.button(
                                "choose-directory",
                                "Use this folder",
                                ButtonStyle::Outline,
                                !selected.is_empty(),
                                cx,
                                move |v, _, cx| {
                                    v.folder
                                        .update(cx, |f, cx| f.set_value(selected.as_str(), cx));
                                    v.action("dismiss-folder", cx);
                                },
                            )),
                    ),
            );
        }
        body = body
            .child(self.errors())
            .child(
                div()
                    .flex()
                    .flex_wrap()
                    .justify_end()
                    .gap_2()
                    .child(self.button(
                        "cancel-folder",
                        "Cancel",
                        ButtonStyle::Outline,
                        true,
                        cx,
                        |v, _, cx| v.close_folder(cx),
                    ))
                    .child(self.button(
                        "save-folder",
                        if keep {
                            "Save unavailable folder"
                        } else {
                            "Add folder"
                        },
                        ButtonStyle::Primary,
                        has_path,
                        cx,
                        move |v, _, cx| v.add_folder(keep, cx),
                    )),
            )
            .when(self.busy(), |v| v.child(loader(24.)));
        div()
            .min_h_full()
            .p_6()
            .flex()
            .items_center()
            .justify_center()
            .child(body)
    }
    fn folders(&self, cx: &mut Context<Self>) -> Div {
        let mut sections = div().flex().flex_col().gap_3();
        for (i, kind) in TYPES.iter().enumerate().filter(|(i, _)| self.selected[*i]) {
            let count = self
                .roots()
                .filter(|r| r.kind.as_str() == kind.kind)
                .count();
            let mut card = div()
                .rounded_2xl()
                .border_1()
                .border_color(theme::border())
                .bg(theme::surface())
                .p_4()
                .child(
                    div()
                        .flex()
                        .items_center()
                        .gap_3()
                        .flex_wrap()
                        .child(icon_tile(kind.icon, false))
                        .child(
                            div()
                                .flex_1()
                                .min_w_0()
                                .child(heading(kind.label, 14.))
                                .child(muted(
                                    if kind.shelf.is_some() {
                                        format!("{count} folders added · On this computer")
                                    } else {
                                        format!("{count} folders added")
                                    },
                                    12.,
                                )),
                        )
                        .when(self.local, |v| {
                            v.child(self.button(
                                ("type-path", i),
                                "Enter a path",
                                ButtonStyle::Link,
                                true,
                                cx,
                                move |v, _, cx| v.start_folder(i, false, cx),
                            ))
                        })
                        .child(
                            self.button(
                                ("add-folder", i),
                                "Add folder",
                                ButtonStyle::Outline,
                                true,
                                cx,
                                move |v, _, cx| v.start_folder(i, true, cx),
                            )
                            .h(px(36.))
                            .px_3(),
                        ),
                );
            if count > 0 {
                let mut rows = div()
                    .mt_3()
                    .border_t_1()
                    .border_color(theme::border())
                    .pt_3()
                    .flex()
                    .flex_col()
                    .gap_2();
                for (j, r) in self
                    .roots()
                    .enumerate()
                    .filter(|(_, r)| r.kind.as_str() == kind.kind)
                {
                    let id = r.id.clone();
                    let confirming = self.confirm_remove.as_ref() == Some(&id);
                    rows = rows.child(
                        div()
                            .rounded_lg()
                            .bg(theme::bg())
                            .px_3()
                            .py_2()
                            .flex()
                            .gap_3()
                            .items_center()
                            .child(symbol("folders", 16., theme::muted()))
                            .child(
                                div()
                                    .flex_1()
                                    .min_w_0()
                                    .child(
                                        div()
                                            .truncate()
                                            .font_family("monospace")
                                            .text_size(px(12.))
                                            .child(r.path.clone()),
                                    )
                                    .child(
                                        div()
                                            .flex()
                                            .gap_2()
                                            .child(muted(r.state.clone(), 11.))
                                            .when_some(r.message.as_ref(), |v, s| {
                                                v.child(muted(s.clone(), 11.))
                                            }),
                                    ),
                            )
                            .child(
                                self.button(
                                    ("remove-root", j),
                                    if confirming {
                                        "Confirm removal"
                                    } else {
                                        "Remove"
                                    },
                                    ButtonStyle::Danger,
                                    true,
                                    cx,
                                    move |v, _, cx| {
                                        if confirming {
                                            v.confirm_remove = None;
                                            if let Some(kind) = TYPES[i].shelf {
                                                v.save_shelf_folder(
                                                    kind,
                                                    PathBuf::from(id.as_str()),
                                                    true,
                                                    cx,
                                                );
                                            } else {
                                                v.dispatch(
                                                    json!({"action":"remove-folder","id":id}),
                                                    cx,
                                                );
                                            }
                                        } else {
                                            v.confirm_remove = Some(id.clone());
                                            cx.notify();
                                        }
                                    },
                                )
                                .h(px(32.)),
                            )
                            .when(confirming, |v| {
                                v.child(
                                    self.button(
                                        ("keep-root", j),
                                        "Cancel",
                                        ButtonStyle::Outline,
                                        true,
                                        cx,
                                        |v, _, cx| {
                                            v.confirm_remove = None;
                                            cx.notify();
                                        },
                                    )
                                    .h(px(32.)),
                                )
                            }),
                    );
                }
                card = card.child(rows);
            }
            sections = sections.child(card);
        }
        sections
    }
    fn review(&self, cx: &mut Context<Self>) -> Div {
        let mut card = div()
            .rounded_2xl()
            .overflow_hidden()
            .bg(theme::surface())
            .border_1()
            .border_color(theme::border());
        for (row, (_, kind)) in TYPES
            .iter()
            .enumerate()
            .filter(|(i, _)| self.selected[*i])
            .enumerate()
        {
            let count = self
                .roots()
                .filter(|r| r.kind.as_str() == kind.kind)
                .count();
            card = card.child(
                div()
                    .px_4()
                    .py_3()
                    .flex()
                    .items_center()
                    .gap_3()
                    .when(row > 0, |v| v.border_t_1().border_color(theme::border()))
                    .child(symbol(kind.active_icon, 20., theme::accent()))
                    .child(div().flex_1().child(heading(kind.label, 14.)))
                    .child(muted(format!("{count} folders"), 12.)),
            );
        }
        let has_shelves = TYPES
            .iter()
            .enumerate()
            .any(|(i, t)| t.shelf.is_some() && self.selected[i]);
        div().child(card).when(has_shelves,|v|v.child(div().id("scan-during-setup").mt_5().p_3().rounded_xl()
            .border_1().border_color(theme::border()).bg(theme::surface()).flex().items_center().justify_between().gap_4()
            .when(!self.busy(),|v|v.tab_index(0).cursor_pointer().focus(|s|s.border_color(theme::accent()))
                .on_click(cx.listener(|view,_,_,cx|{view.scan_on_finish=!view.scan_on_finish;cx.notify();})))
            .child(div().flex_1().child(heading("Scan during setup",14.))
                .child(muted("Video folders scan when added. Loom scans the other folders before setup finishes.",12.)))
            .child(div().size(px(16.)).rounded_sm().border_1().border_color(theme::muted())
                .when(self.scan_on_finish,|v|v.bg(theme::accent()).child(symbol("check",14.,theme::accent_foreground()))))))
    }
    fn advance(&mut self, cx: &mut Context<Self>) {
        self.dispatch(
            json!({"action":"continue","allowEmpty":self.model.roots.is_empty()}),
            cx,
        );
    }
    fn skip_libraries(&mut self, cx: &mut Context<Self>) {
        if self.roots().next().is_none() && !self.confirm_empty {
            self.confirm_empty = true;
            cx.notify();
        } else {
            self.advance(cx);
        }
    }
    fn libraries(&self, width: gpui::Pixels, cx: &mut Context<Self>) -> Div {
        let index = match self.page {
            LibraryPage::Types => 0,
            LibraryPage::Folders => 1,
            LibraryPage::Review => 2,
        };
        let selected = self.selected.iter().filter(|k| **k).count();
        let count = self.model.roots.len() + self.shelf_roots.len();
        let (title,copy):( &'static str,SharedString)=match self.page {
            LibraryPage::Types=>("Choose your libraries","Pick what you keep on this server. You can add more libraries or folders in Settings at any time.".into()),
            LibraryPage::Folders=>("Add folders","Each library can use one or several local or mounted network folders. Loom leaves the original files in place.".into()),
            LibraryPage::Review=>("Review your libraries",format!("You selected {selected} {} with {count} {}.",if selected==1{"library"}else{"libraries"},if count==1{"folder"}else{"folders"}).into()),
        };
        let content = match self.page {
            LibraryPage::Types => self.choose_types(
                if width >= px(1024.) {
                    3
                } else if width >= px(640.) {
                    2
                } else {
                    1
                },
                cx,
            ),
            LibraryPage::Folders => self.folders(cx),
            LibraryPage::Review => self.review(cx),
        };
        div().min_h_full().w_full().max_w(px(1024.)).mx_auto().px(px(if width>=px(640.){40.}else{24.})).py_8().flex().flex_col()
            .child(div().flex().items_center().justify_between().gap_4()
                .child(div().child(heading("LIBRARY SETUP",12.).text_color(theme::accent())).child(muted(format!("Step {} of 3",index+1),14.).mt_1()))
                .child(self.button("skip-libraries","Set up later",ButtonStyle::Link,true,cx,|v,_,cx|v.skip_libraries(cx)).text_color(theme::muted()).px_3().py_2()))
            .child(div().mt_6().flex().gap_2().children((0..3).map(|i|div().flex_1().h(px(4.)).rounded_full()
                .bg(if i<=index{theme::accent()}else{theme::surface_3()}))))
            .child(div().flex_1().py_10().child(heading(title,30.).font_weight(FontWeight::BOLD))
                .child(muted(copy,14.).mt_2().max_w(px(672.)).line_height(px(24.))).child(div().mt_6().child(content))
                .child(self.errors().mt_4())
                .when(self.confirm_empty,|v|v.child(message("No libraries added yet. Continue without one and add folders later?",false).mt_4())
                    .child(div().flex().gap_2().mt_2()
                        .child(self.button("confirm-empty","Continue without folders",ButtonStyle::Primary,true,cx,|v,_,cx|v.advance(cx)))
                        .child(self.button("cancel-empty","Cancel",ButtonStyle::Outline,true,cx,|v,_,cx|{v.confirm_empty=false;cx.notify();})))))
            .child(div().flex().items_center().justify_between().gap_3().border_t_1().border_color(theme::border()).pt_5()
                .child(self.button("library-back","Back",ButtonStyle::Outline,index>0,cx,|v,_,cx|{
                    v.library_page(if v.page==LibraryPage::Review{LibraryPage::Folders}else{LibraryPage::Types},cx);
                }))
                .child(self.hosted(cx))
                .child(self.button("library-next",["Choose folders","Review","Finish setup"][index],ButtonStyle::Primary,
                    (index==0 && selected>0)||(index>0 && count>0),cx,|v,_,cx|match v.page{
                        LibraryPage::Types=>v.library_page(LibraryPage::Folders,cx),LibraryPage::Folders=>v.library_page(LibraryPage::Review,cx),
                        LibraryPage::Review=>v.finish_libraries(cx),
                    }).when(index<2,|v|v.child(symbol("right",16.,theme::accent_foreground())))))
    }
    fn save_metadata(&mut self, cx: &mut Context<Self>) {
        let keys: serde_json::Map<_, _> = PROVIDERS
            .iter()
            .zip(&self.keys)
            .map(|(p, field)| (p.id.to_owned(), json!(field.read(cx).value())))
            .collect();
        self.dispatch(json!({"action":"metadata","keys":keys}), cx);
    }
    fn metadata(&self, cx: &mut Context<Self>) -> Div {
        let mut list = div().flex().flex_col().gap_3().child(message(
            "Add any keys you use now, or set them up later in Settings.",
            false,
        ));
        for (i, p) in PROVIDERS.iter().enumerate() {
            let saved = self.model.configured.iter().any(|id| id == p.id);
            let result = self.model.results.get(p.id);
            list=list.child(div().bg(theme::surface_2()).rounded_xl().p_4().child(
                div().flex().items_center().gap_2().child(heading(p.label,14.)).child(badge(p.badge))
                    .when(saved,|v|v.child(badge("Saved").text_color(theme::accent()))))
                .child(muted(p.copy,12.).mt_1())
                .child(self.button(("get-key",i),"Get API key ↗",ButtonStyle::Link,true,cx,move|_,_,cx|cx.open_url(p.url)).text_size(px(12.)))
                .child(div().mt_3().flex().items_center().gap_2().child(div().flex_1().min_w_0().child(self.secret(&self.keys[i],i+2,cx)))
                    .child(self.button(("test",i),"Test",ButtonStyle::Outline,true,cx,move|v,_,cx|{
                        v.dispatch(json!({"action":"test-metadata","provider":p.id,"value":v.keys[i].read(cx).value()}),cx);
                    }).h(px(36.))))
                .when_some(result,|v,r|v.child(muted(r.text.clone(),12.).mt_2().text_color(if r.error{theme::error()}else{theme::text()}))));
        }
        list.when_some(self.model.field_errors.get("metadataError"), |v, error| {
            v.child(message(error.clone(), true))
        })
    }
    fn final_steps(&self, width: gpui::Pixels, cx: &mut Context<Self>) -> Div {
        let ready = self.model.step == Step::Ready;
        let narrow = width < px(780.);
        let mut rail = div()
            .flex()
            .flex_col()
            .gap_6()
            .when(!narrow, |v| v.w(px(260.)).flex_shrink_0())
            .child(
                div()
                    .child(crate::shell::logo(104., 29.))
                    .child(muted("First-time setup", 12.).mt_2()),
            );
        let mut steps = div()
            .flex()
            .gap(px(2.))
            .when(!narrow, |v| v.flex_col())
            .when(narrow, |v| v.flex_wrap());
        for (i, title) in ["Account and server", "Libraries", "Metadata", "Ready"]
            .iter()
            .enumerate()
        {
            let current = i == if ready { 3 } else { 2 };
            steps = steps.child(
                div()
                    .flex()
                    .items_center()
                    .gap_2()
                    .py_2()
                    .px_3()
                    .rounded_lg()
                    .when(current, |v| v.bg(theme::sidebar_active_bg()))
                    .child(
                        div()
                            .size(px(22.))
                            .flex_shrink_0()
                            .rounded_full()
                            .flex()
                            .items_center()
                            .justify_center()
                            .text_size(px(11.))
                            .bg(if current {
                                theme::accent()
                            } else {
                                theme::surface_3()
                            })
                            .text_color(if current {
                                theme::accent_foreground()
                            } else {
                                theme::muted()
                            })
                            .when(i < if ready { 3 } else { 2 }, |v| {
                                v.child(symbol("check", 13., theme::accent()))
                            })
                            .when(i >= if ready { 3 } else { 2 }, |v| {
                                v.child(format!("{}", i + 1))
                            }),
                    )
                    .child(heading(*title, 13.))
                    .when(!narrow && i == 2, |v| v.child(muted("Optional", 11.))),
            );
        }
        rail = rail.child(steps).child(self.hosted(cx));
        let mut card = div()
            .min_w_0()
            .flex_1()
            .p(px(28.))
            .rounded_xl()
            .border_1()
            .border_color(theme::panel_border())
            .bg(theme::surface())
            .child(heading(self.model.title.clone(), 22.))
            .child(muted(self.model.copy.clone(), 13.).mt(px(6.)))
            .child(self.errors().mt_3());
        if ready {
            let mut summary = div()
                .mt_4()
                .border_1()
                .border_color(theme::border())
                .rounded_xl();
            for (label, value) in &self.model.summary {
                summary = summary.child(
                    div()
                        .flex()
                        .justify_between()
                        .gap_4()
                        .px_4()
                        .py_3()
                        .child(muted(label.clone(), 13.))
                        .child(heading(value.clone(), 14.)),
                );
            }
            card = card.child(summary).child(
                div()
                    .mt_4()
                    .flex()
                    .items_center()
                    .gap_3()
                    .when(self.model.error.is_empty(), |v| v.child(loader(36.)))
                    .child(muted(self.model.progress.clone(), 14.)),
            );
        } else {
            card = card.child(div().mt_4().child(self.metadata(cx)));
        }
        card = card.child(
            div()
                .mt_6()
                .pt_4()
                .border_t_1()
                .border_color(theme::border())
                .flex()
                .items_center()
                .gap_2()
                .flex_wrap()
                .child(self.button(
                    "previous",
                    "Back",
                    ButtonStyle::Outline,
                    true,
                    cx,
                    |v, _, cx| v.action("back", cx),
                ))
                .child(div().flex_1())
                .when(!ready, |d| {
                    d.child(
                        self.button(
                            "skip-metadata",
                            "Set up later",
                            ButtonStyle::Link,
                            true,
                            cx,
                            |v, _, cx| v.dispatch(json!({"action":"metadata","skip":true}), cx),
                        )
                        .text_color(theme::muted())
                        .px_3(),
                    )
                })
                .child(
                    self.button(
                        "continue-setup",
                        if ready {
                            if self.busy() {
                                "Preparing library…"
                            } else {
                                "Retry"
                            }
                        } else if self.model.operation.as_str() == "metadata" {
                            "Saving…"
                        } else {
                            "Continue"
                        },
                        ButtonStyle::Primary,
                        true,
                        cx,
                        move |v, _, cx| {
                            if ready {
                                v.action("finish", cx);
                            } else {
                                v.save_metadata(cx);
                            }
                        },
                    )
                    .when(!ready && !self.busy(), |v| {
                        v.child(symbol("right", 16., theme::accent_foreground()))
                    }),
                ),
        );
        div()
            .mx_auto()
            .w_full()
            .max_w(px(1080.))
            .px(px(if narrow { 20. } else { 40. }))
            .py_10()
            .flex()
            .gap(px(if narrow { 20. } else { 48. }))
            .when(!narrow, |v| v.items_start())
            .when(narrow, |v| v.flex_col())
            .child(rail)
            .child(card)
    }
    fn on_key(&mut self, event: &KeyDownEvent, window: &mut Window, cx: &mut Context<Self>) {
        if tab(event, window, cx) || self.busy() || !self.model.ready {
            return;
        }
        let focused = |field: &FormField| {
            let f = field.read(cx);
            f.focus_handle(cx).is_focused(window) && !f.is_composing()
        };
        if event.keystroke.key == "escape" {
            if self.edit_folder.is_some() {
                self.close_folder(cx);
            } else if self.confirm_empty || self.confirm_remove.is_some() {
                self.confirm_empty = false;
                self.confirm_remove = None;
                cx.notify();
            } else if self.model.step == Step::Libraries {
                self.skip_libraries(cx);
            } else {
                return;
            }
        } else if event.keystroke.key == "enter" {
            if self.edit_folder.is_some() && focused(&self.query) {
                self.search_folders(cx);
            } else if self.edit_folder.is_some() && focused(&self.folder) {
                self.add_folder(false, cx);
            } else if matches!(self.model.step, Step::Account | Step::Resume)
                && [
                    &self.name,
                    &self.server,
                    &self.claim,
                    &self.password,
                    &self.confirmation,
                ]
                .into_iter()
                .any(focused)
            {
                self.submit_owner(cx);
            } else if self.model.step == Step::Metadata && self.keys.iter().any(focused) {
                self.save_metadata(cx);
            } else {
                return;
            }
        } else {
            return;
        }
        cx.stop_propagation();
    }
}
fn badge(text: &'static str) -> Div {
    div()
        .rounded_full()
        .bg(theme::surface_3())
        .text_color(theme::muted())
        .px_2()
        .py(px(3.))
        .text_size(px(11.))
        .child(text)
}
impl Render for Setup {
    fn render(&mut self, window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let width = window.viewport_size().width;
        if self.initial_account && self.model.ready {
            self.initial_account = false;
            if self.local && self.model.step == Step::Account {
                crate::connections::first_run_choices(window, cx);
            }
        }
        if self.focus_page {
            self.focus_page = false;
            let focus = if self.edit_folder.is_some() {
                self.folder.read(cx).focus_handle(cx)
            } else if self.model.ready && self.model.step == Step::Account {
                self.name.read(cx).focus_handle(cx)
            } else if self.model.step == Step::Resume {
                self.password.read(cx).focus_handle(cx)
            } else {
                self.focus.clone()
            };
            window.focus(&focus);
        }
        let content = if !self.model.ready {
            div()
                .min_h_full()
                .p_8()
                .flex()
                .flex_col()
                .items_center()
                .justify_center()
                .gap_4()
                .when(self.model.error.is_empty(), |v| v.child(loader(36.)))
                .child(heading(self.model.title.clone(), 22.))
                .child(muted(self.model.copy.clone(), 14.))
                .child(self.errors())
                .when(!self.model.error.is_empty(), |v| {
                    v.child(self.button(
                        "reload",
                        "Reload setup",
                        ButtonStyle::Outline,
                        true,
                        cx,
                        |v, _, cx| v.action("reload", cx),
                    ))
                })
                .child(self.hosted(cx))
        } else {
            match self.model.step {
                Step::Account | Step::Profile | Step::Resume => self.account(width < px(768.), cx),
                Step::Libraries => {
                    if let Some(i) = self.edit_folder {
                        self.folder_editor(i, cx)
                    } else {
                        self.libraries(width, cx)
                    }
                }
                Step::Metadata | Step::Ready => self.final_steps(width, cx),
            }
        };
        div()
            .id("native-setup")
            .size_full()
            .min_h_0()
            .overflow_y_scroll().restrict_scroll_axis()
            .track_scroll(&self.scroll)
            .track_focus(&self.focus)
            .tab_group()
            .bg(theme::bg())
            .text_color(theme::text())
            .text_size(px(14.))
            .on_key_down(cx.listener(Self::on_key))
            .child(content)
    }
}
