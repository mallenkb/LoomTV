use crate::ui::ScrollAxisExt as _;
use crate::{
    appearance, server,
    setup::{self, ButtonStyle, FormField, InputStyle, button, heading, muted, symbol},
    text_field::TextField,
    theme,
};
use anyhow::{Context as _, Result, ensure};
use gpui::{
    Context, Div, EventEmitter, FocusHandle, Focusable, FontWeight, IntoElement, KeyDownEvent,
    Render, SharedString, Subscription, Window, div, prelude::*, px,
};
use serde::{Deserialize, Serialize};
use std::{
    fs,
    io::{Read, Write},
    path::PathBuf,
};
use url::Url;

#[derive(Deserialize, Serialize)]
#[serde(tag = "mode", rename_all = "camelCase", deny_unknown_fields)]
enum Preference {
    Automatic,
    Server { origin: String },
}

fn settings_path() -> Result<PathBuf> {
    Ok(dirs::config_dir()
        .context("Could not locate the settings folder.")?
        .join("LoomTV GPUI")
        .join("connection.json"))
}

pub fn startup() -> Result<Option<Url>> {
    if let Some(setting) = std::env::var("LOOM_GPUI_SERVER")
        .ok()
        .filter(|setting| !setting.trim().is_empty())
    {
        return Ok(Some(
            server::parse_origin(&setting).context("Invalid LOOM_GPUI_SERVER address.")?,
        ));
    }
    let path = settings_path()?;
    let file = match fs::File::open(&path) {
        Ok(file) => file,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
            return server::configured_server();
        }
        Err(error) => return Err(error).context("Could not read the saved server connection."),
    };
    let mut bytes = Vec::new();
    file.take(8193).read_to_end(&mut bytes)?;
    ensure!(
        bytes.len() <= 8192,
        "The saved server connection is too large."
    );
    match serde_json::from_slice(&bytes).context("Could not read the saved server connection.")? {
        Preference::Automatic => Ok(None),
        Preference::Server { origin } => Ok(Some(server::parse_origin(&origin)?)),
    }
}

fn remember(origin: &Url, automatic: bool) -> Result<()> {
    let preference = if automatic {
        Preference::Automatic
    } else {
        Preference::Server {
            origin: origin.origin().ascii_serialization(),
        }
    };
    let path = settings_path()?;
    let directory = path
        .parent()
        .context("Could not locate the settings folder.")?;
    fs::create_dir_all(directory)?;
    let mut staged = tempfile::NamedTempFile::new_in(directory)?;
    serde_json::to_writer(&mut staged, &preference)?;
    staged.write_all(b"\n")?;
    staged.as_file().sync_all()?;
    staged.persist(path)?;
    Ok(())
}

pub struct ConnectionChange {
    pub origin: Url,
    pub automatic: bool,
}

#[derive(Clone, Copy, PartialEq)]
enum Page {
    Choose,
    Connect,
}

pub struct Connections {
    address: FormField,
    _address_changes: Subscription,
    focus: FocusHandle,
    focus_page: bool,
    page: Page,
    manual: bool,
    current: Option<Url>,
    electron: Option<Url>,
    automatic: bool,
    generation: u64,
    pending: Option<bool>,
    scanning: bool,
    retry: Option<bool>,
    notice: SharedString,
    environment_override: bool,
    first_run: bool,
    hovered_location: Option<bool>,
}

// Explicit and bundled origins bypass the first-run chooser.
fn needs_onboarding() -> bool {
    settings_path().is_ok_and(|path| !path.exists())
        && startup().is_ok_and(|origin| origin.is_none())
}

fn choose_style(classic: bool) -> Result<()> {
    // Keep the same preferences file used by Settings, including fields from newer clients.
    let path = settings_path()?.with_file_name("appearance.json");
    let mut settings: serde_json::Map<String, serde_json::Value> = match fs::File::open(&path) {
        Ok(file) => serde_json::from_reader(file.take(8193))
            .context("Could not read appearance settings.")?,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Default::default(),
        Err(error) => return Err(error.into()),
    };
    settings.insert("classic".into(), classic.into());
    settings.insert("override_profile".into(), true.into());
    if !classic {
        settings.insert("light".into(), false.into());
    }
    let directory = path
        .parent()
        .context("Could not locate the settings folder.")?;
    fs::create_dir_all(directory)?;
    let mut file = tempfile::NamedTempFile::new_in(directory)?;
    serde_json::to_writer(&mut file, &settings)?;
    file.persist(path)?;
    appearance::load();
    Ok(())
}

impl EventEmitter<ConnectionChange> for Connections {}

impl Connections {
    pub fn new(cx: &mut Context<Self>) -> Self {
        let address = cx.new(|cx| TextField::new("", "192.168.1.50:3848", cx));
        let address = FormField::new(address, InputStyle::Address, cx);
        let changes = cx.observe(&address, |_, _, cx| cx.notify());
        let first_run = needs_onboarding();
        Self {
            address,
            _address_changes: changes,
            focus: cx.focus_handle(),
            focus_page: true,
            first_run,
            hovered_location: None,
            page: if first_run {
                Page::Choose
            } else {
                Page::Connect
            },
            current: None,
            electron: None,
            automatic: true,
            pending: None,
            scanning: false,
            manual: true,
            generation: 0,
            retry: None,
            notice: SharedString::default(),
            environment_override: std::env::var("LOOM_GPUI_SERVER")
                .is_ok_and(|s| !s.trim().is_empty()),
        }
    }

    pub fn sync(&mut self, origin: &Url, automatic: bool, verified: bool, cx: &mut Context<Self>) {
        self.cancel(cx);
        self.current = verified.then(|| origin.clone());
        self.electron = self.current.clone().filter(|_| automatic);
        self.automatic = automatic;
        self.page = Page::Connect;
        self.manual = !automatic || !verified;
        self.focus_page = true;
        self.address.update(cx, |field, cx| {
            field.set_value(
                if automatic {
                    String::new()
                } else {
                    origin.origin().ascii_serialization()
                },
                cx,
            )
        });
    }

    pub fn connected(&mut self, origin: &Url, cx: &mut Context<Self>) {
        self.current = Some(origin.clone());
        if self.automatic {
            self.electron = self.current.clone();
        }
        cx.notify();
    }

    pub fn is_checking(&self) -> bool {
        self.pending.is_some()
    }

    pub fn cancel(&mut self, cx: &mut Context<Self>) {
        self.generation = self.generation.wrapping_add(1);
        self.pending = None;
        self.scanning = false;
        self.retry = None;
        self.notice = SharedString::default();
        cx.notify();
    }

    pub fn error(&mut self, message: String, cx: &mut Context<Self>) {
        self.cancel(cx);
        self.page = Page::Connect;
        self.manual = true;
        self.retry = Some(self.automatic);
        self.notice = message.into();
        cx.notify();
    }

    fn scan(&mut self, cx: &mut Context<Self>) {
        self.cancel(cx);
        self.scanning = true;
        let generation = self.generation;
        let scan = cx
            .background_executor()
            .spawn(async { server::find_existing() });
        cx.spawn(async move |this, cx| {
            let found = scan.await;
            let _ = this.update(cx, |panel, cx| {
                if generation != panel.generation {
                    return;
                }
                panel.scanning = false;
                panel.electron = found.ok();
                if panel.electron.is_none() {
                    panel.manual = true;
                }
                cx.notify();
            });
        })
        .detach();
        cx.notify();
    }

    fn connect(&mut self, automatic: bool, cx: &mut Context<Self>) {
        if self.is_checking() {
            return;
        }
        self.cancel(cx);
        self.page = Page::Connect;
        let address = self.address.read(cx).value().trim().to_owned();
        let origin = if automatic {
            None
        } else {
            let input = if address.contains("://") {
                address.clone()
            } else {
                format!("https://{address}")
            };
            match server::parse_origin(&input) {
                Ok(origin) => Some(origin),
                Err(error) => {
                    self.notice = error.to_string().into();
                    self.manual = true;
                    cx.notify();
                    return;
                }
            }
        };
        self.pending = Some(automatic);
        let generation = self.generation;
        let discovery = cx.background_executor().spawn(async move {
            if let Some(origin) = origin {
                server::discover(origin.clone())?;
                Ok(origin)
            } else {
                server::find_existing()
            }
        });
        cx.spawn(async move |this, cx| {
            let found = discovery.await;
            let _ = this.update(cx, |panel, cx| {
                if panel.generation != generation {
                    return;
                }
                panel.pending = None;
                if !automatic && panel.address.read(cx).value().trim() != address {
                    panel.notice = "The address changed. Connect to check the new address.".into();
                } else {
                    match found.and_then(|origin| {
                        remember(&origin, automatic)
                            .context("Could not save the server connection.")?;
                        Ok(ConnectionChange { origin, automatic })
                    }) {
                        Ok(change) => {
                            panel.first_run = false;
                            cx.emit(change);
                        }
                        Err(error) => {
                            panel.retry = Some(automatic);
                            panel.notice = format!("{error:#}").into();
                            panel.manual = true;
                        }
                    }
                }
                cx.notify();
            });
        })
        .detach();
        cx.notify();
    }

    fn choose(&self, narrow: bool, cx: &mut Context<Self>) -> Div {
        let row = || div().mt_3().flex().when(narrow, |v| v.flex_col());
        let mut styles = row().gap_3();
        for (classic, name, icon, copy) in [
            (
                false,
                "Modern",
                "clapper",
                "A cinematic hero with floating navigation.",
            ),
            (true, "Classic", "grid", "The familiar Loom library layout."),
        ] {
            let selected = appearance::classic() == classic;
            styles = styles.child(
                setup::tile(name, selected)
                    .flex_1()
                    .min_h(px(96.))
                    .gap_3()
                    .on_click(cx.listener(move |panel, _, _, cx| {
                        match choose_style(classic) {
                            Ok(()) => {
                                panel.notice = SharedString::default();
                                cx.refresh_windows();
                            }
                            Err(error) => panel.notice = error.to_string().into(),
                        }
                        cx.notify();
                    }))
                    .child(setup::icon_tile(icon, selected))
                    .child(
                        div()
                            .flex_1()
                            .child(
                                div()
                                    .flex()
                                    .justify_between()
                                    .child(heading(name, 14.))
                                    .when(selected, |d| {
                                        d.child(symbol("check", 16., theme::accent()))
                                    }),
                            )
                            .child(muted(copy, 12.).mt_1().line_height(px(20.))),
                    ),
            );
        }
        let mut locations = row().gap_4();
        for (local, name, icon, copy) in [
            (
                true,
                "Connect to Electron",
                "server",
                "Use the Loom library on this computer.",
            ),
            (
                false,
                "Connect to a host",
                "shelf",
                "Find and connect to a host on your network.",
            ),
        ] {
            let hovered = self.hovered_location == Some(local);
            locations = locations.child(
                setup::tile(name, false)
                    .on_hover(cx.listener(move |v, over, _, cx| {
                        if *over {
                            v.hovered_location = Some(local);
                        } else if v.hovered_location == Some(local) {
                            v.hovered_location = None;
                        }
                        cx.notify();
                    }))
                    .group(name)
                    .flex_col()
                    .flex_1()
                    .on_click(cx.listener(move |panel, _, _, cx| {
                        panel.focus_page = true;
                        panel.page = Page::Connect;
                        if local {
                            panel.connect(true, cx);
                        } else {
                            panel.scan(cx);
                        }
                    }))
                    .child(setup::icon_tile(icon, false).rounded_lg())
                    .child(
                        div()
                            .mt_3()
                            .flex()
                            .items_center()
                            .justify_between()
                            .child(heading(name, 18.))
                            .child(setup::forward_arrow(name, hovered)),
                    )
                    .child(muted(copy, 14.).mt_2().line_height(px(24.))),
            );
        }
        div()
            .child(Self::intro(
                "Set up Loom",
                "Choose how Loom looks, then tell us where your library lives.",
                narrow,
            ))
            .child(heading("Choose your style", 14.).mt_8())
            .child(styles)
            .child(heading("Where is your library?", 14.).mt_8())
            .child(locations)
            .when(!self.notice.is_empty(), |v| {
                v.child(setup::message(self.notice.clone(), true).mt_4())
            })
    }

    fn intro(title: &'static str, copy: &'static str, narrow: bool) -> Div {
        div()
            .flex()
            .flex_col()
            .items_center()
            .text_center()
            .child(setup::brand())
            .child(
                heading(title, if narrow { 24. } else { 30. })
                    .mt_4()
                    .font_weight(FontWeight::BOLD),
            )
            .child(muted(copy, 14.).mt_2().max_w(px(448.)).line_height(px(24.)))
    }

    fn remote(&self, narrow: bool, cx: &mut Context<Self>) -> Div {
        let idle = !self.is_checking();
        let section = || div().px(px(if narrow { 20. } else { 24. })).py_4();
        let status = if self.scanning {
            "Looking for hosts…"
        } else if self.electron.is_some() {
            "Select the one you want to connect to."
        } else {
            "Open LoomTV Electron to make its library available."
        };
        let mut hosts = section();
        if self.scanning {
            hosts = hosts.child(
                div()
                    .flex()
                    .items_center()
                    .justify_center()
                    .gap_3()
                    .py_8()
                    .rounded_xl()
                    .bg(theme::bg())
                    .child(setup::loader(20.))
                    .child(muted("Looking for Loom Media Server hosts…", 14.)),
            );
        } else {
            hosts = hosts
                .when(self.electron.is_none(), |v| {
                    v.child(
                        muted(
                            "No hosts found automatically. Enter the address manually below.",
                            14.,
                        )
                        .py_8()
                        .px_4()
                        .rounded_xl()
                        .bg(theme::bg())
                        .border_1()
                        .border_color(theme::border())
                        .text_center()
                        .mb_2(),
                    )
                })
                .child(
                    div()
                        .flex()
                        .items_center()
                        .gap_3()
                        .p_4()
                        .rounded_xl()
                        .border_1()
                        .border_color(theme::border())
                        .bg(theme::bg())
                        .child(setup::icon_tile("laptop", false))
                        .child(
                            div()
                                .flex_1()
                                .min_w_0()
                                .child(heading("Electron library", 14.))
                                .child(
                                    muted(
                                        self.electron.as_ref().map_or_else(
                                            || SharedString::from("This computer"),
                                            |u| u.origin().ascii_serialization().into(),
                                        ),
                                        12.,
                                    )
                                    .truncate(),
                                ),
                        )
                        .child(button(
                            "connect-electron",
                            if self.pending == Some(true) {
                                "Connecting…"
                            } else if self.retry == Some(true) {
                                "Retry"
                            } else {
                                "Connect to Electron"
                            },
                            ButtonStyle::Outline,
                            idle,
                            cx,
                            |panel: &mut Self, _, cx| panel.connect(true, cx),
                        )),
                );
        }
        let manual = section()
            .border_t_1()
            .border_color(theme::border())
            .child(button(
                "toggle-manual",
                if self.manual {
                    "Hide manual address"
                } else {
                    "Can't find your host? Enter its address manually"
                },
                ButtonStyle::Link,
                idle,
                cx,
                |panel: &mut Self, _, cx| {
                    panel.manual = !panel.manual;
                    cx.notify();
                },
            ))
            .when(self.manual, |v| {
                v.child(
                    muted("Host IP address and port", 12.)
                        .font_weight(FontWeight::SEMIBOLD)
                        .mt_4()
                        .mb_2(),
                )
                .child(self.address.clone())
                .when(!self.address.read(cx).value().trim().is_empty(), |v| {
                    v.child(
                        button(
                            "connect-address",
                            if self.pending == Some(false) {
                                "Connecting…"
                            } else if self.retry == Some(false) {
                                "Retry"
                            } else {
                                "Connect to address"
                            },
                            ButtonStyle::Primary,
                            idle,
                            cx,
                            |panel: &mut Self, _, cx| panel.connect(false, cx),
                        )
                        .mt_2()
                        .w_full()
                        .h(px(48.))
                        .rounded_xl(),
                    )
                })
            })
            .when(self.is_checking(), |v| {
                v.child(
                    div()
                        .mt_4()
                        .flex()
                        .gap_3()
                        .items_center()
                        .child(setup::loader(24.))
                        .child(muted("Connecting to Loom Media Server…", 14.))
                        .child(button(
                            "cancel-connection",
                            "Cancel",
                            ButtonStyle::Outline,
                            true,
                            cx,
                            |panel: &mut Self, _, cx| panel.cancel(cx),
                        )),
                )
            })
            .when(!self.notice.is_empty(), |v| {
                v.child(setup::message(self.notice.clone(), true).mt_4())
            })
            .when_some(self.current.as_ref(), |v, url| {
                v.child(
                    setup::message(
                        format!("Connected to {}", url.origin().ascii_serialization()),
                        false,
                    )
                    .mt_4(),
                )
            })
            .when(self.environment_override, |v| {
                v.child(
                    muted(
                        "LOOM_GPUI_SERVER overrides the saved address at startup.",
                        12.,
                    )
                    .mt_4(),
                )
            });
        div()
            .child(Self::intro(
                "Connect to a host",
                "Choose the Loom library on this computer or enter your server’s address.",
                narrow,
            ))
            .child(
                div()
                    .mt_6()
                    .overflow_hidden()
                    .rounded_2xl()
                    .border_1()
                    .border_color(theme::border())
                    .bg(theme::surface())
                    .shadow_lg()
                    .child(
                        section()
                            .border_b_1()
                            .border_color(theme::border())
                            .flex()
                            .items_center()
                            .justify_between()
                            .gap_4()
                            .child(
                                div()
                                    .min_w_0()
                                    .child(heading("Hosts on this network", 16.))
                                    .child(muted(status, 14.).mt(px(2.))),
                            )
                            .child(
                                button(
                                    "rescan",
                                    if self.scanning { "Scanning" } else { "Rescan" },
                                    ButtonStyle::Outline,
                                    !self.scanning && idle,
                                    cx,
                                    |panel: &mut Self, _, cx| panel.scan(cx),
                                )
                                .h(px(36.)),
                            ),
                    )
                    .child(hosts)
                    .child(manual),
            )
    }
}

impl Render for Connections {
    fn render(&mut self, window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let width = window.viewport_size().width;
        let narrow = width < px(640.);
        if self.focus_page {
            self.focus_page = false;
            self.focus.focus(window);
        }
        div()
            .id("connections")
            .size_full()
            .min_h_0()
            .overflow_y_scroll().restrict_scroll_axis()
            .tab_group()
            .track_focus(&self.focus)
            .bg(theme::bg())
            .text_color(theme::text())
            .text_size(px(14.))
            .on_key_down(cx.listener(|panel, event: &KeyDownEvent, window, cx| {
                if setup::tab(event, window, cx) {
                    return;
                }
                let field = panel.address.read(cx);
                if event.keystroke.key == "enter"
                    && panel.manual
                    && field.focus_handle(cx).is_focused(window)
                    && !field.is_composing()
                {
                    panel.connect(false, cx);
                    cx.stop_propagation();
                }
            }))
            .child(
                div()
                    .w_full()
                    .max_w(px(1024.))
                    .mx_auto()
                    .px_8()
                    .py_10()
                    .child(
                        div()
                            .w_full()
                            .max_w(px(760.))
                            .mx_auto()
                            .child(div().min_h(px(40.)).flex().items_center().when(
                                self.page == Page::Connect,
                                |v| {
                                    v.child(
                                        button(
                                            "back-to-choice",
                                            "Back",
                                            ButtonStyle::Outline,
                                            true,
                                            cx,
                                            |panel: &mut Self, _, cx| {
                                                panel.cancel(cx);
                                                panel.page = Page::Choose;
                                                panel.focus_page = true;
                                            },
                                        )
                                        .h(px(36.)),
                                    )
                                },
                            ))
                            .child(
                                div()
                                    .py(px(if width >= px(1024.) { 64. } else { 48. }))
                                    .child(if self.page == Page::Choose {
                                        self.choose(narrow, cx)
                                    } else {
                                        self.remote(narrow, cx)
                                    }),
                            ),
                    ),
            )
    }
}

// App.tsx keeps existing libraries on the normal startup path. Only intercept
// the first unclaimed, automatically discovered desktop host.
pub(super) fn first_run_choices(window: &mut Window, cx: &mut gpui::App) {
    window.defer(cx, |window, cx| {
        if let Some(Some(desktop)) = window.root::<crate::Desktop>() {
            desktop.update(cx, |desktop, cx| {
                if desktop.screen == crate::Screen::Setup
                    && desktop.auto_server
                    && desktop.connection.read(cx).first_run
                {
                    desktop.connection_settings(cx);
                    desktop.connection.update(cx, |panel, cx| {
                        panel.page = Page::Choose;
                        panel.focus_page = true;
                        cx.notify();
                    });
                }
            });
        }
    });
}

pub(super) fn back_to_choices(window: &mut Window, cx: &mut gpui::App) {
    window.defer(cx, |window, cx| {
        if let Some(Some(desktop)) = window.root::<crate::Desktop>() {
            desktop.update(cx, |desktop, cx| {
                desktop.connection_settings(cx);
                desktop.connection.update(cx, |panel, cx| {
                    panel.cancel(cx);
                    panel.page = Page::Choose;
                    panel.focus_page = true;
                });
            });
        }
    });
}
