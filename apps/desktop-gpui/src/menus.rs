use super::{Desktop, Screen};
use gpui::AppContext;
use gpui::{
    App, Context, KeyBinding, Menu, MenuItem, OsAction, PathPromptOptions, Window, actions,
};
use serde_json::json;

actions!(
    loom,
    [
        Quit,
        CloseWindow,
        FullScreen,
        OpenPlayer,
        OpenSettings,
        OpenSearch,
        Hide,
        HideOthers,
        ShowAll,
        Minimize,
        ZoomWindow,
        LibraryFolders,
        FileOrganization,
        OtherMedia,
        LiveTv,
        Scan,
        AddMovies,
        AddShows,
        AddAnime,
        AddVideos,
        Cut,
        Copy,
        Paste,
        SelectAll,
        Undo,
        Redo
    ]
);

fn with_desktop(
    cx: &mut App,
    action: impl FnOnce(&mut Desktop, &mut Window, &mut Context<Desktop>),
) {
    if let Some(handle) = cx.active_window().and_then(|w| w.downcast::<Desktop>()) {
        let _ = handle.update(cx, action);
    }
}

fn add_folder(kind: &'static str, cx: &mut App) {
    with_desktop(cx, |desktop, _, cx| pick_folder(kind, desktop, cx));
}

pub(crate) fn pick_folder(kind: &'static str, desktop: &mut Desktop, cx: &mut Context<Desktop>) {
    if !desktop.can_manage {
        desktop.notice = "Sign in with library management permission to add a folder.".into();
        cx.notify();
        return;
    }
    let loopback = match desktop.server.host() {
        Some(url::Host::Domain(host)) => host == "localhost",
        Some(url::Host::Ipv4(ip)) => ip.is_loopback(),
        Some(url::Host::Ipv6(ip)) => ip.is_loopback(),
        None => false,
    };
    if !loopback {
        desktop.folders(cx);
        desktop.folders.new_path = Some((
            cx.new(|cx| crate::text_field::TextField::new("", "Folder path on the server", cx)),
            kind,
        ));
        cx.notify();
        return;
    }
    let generation = desktop.session_generation;
    let picker = cx.prompt_for_paths(PathPromptOptions {
        files: false,
        directories: true,
        multiple: false,
        prompt: Some("Add library folder".into()),
    });
    cx.spawn(async move |this, cx| {
        let picked = picker.await;
        let _ = this.update(cx, |desktop, cx| {
            if !desktop.can_manage || desktop.session_generation != generation {
                return;
            }
            match picked {
                Ok(Ok(Some(paths))) => {
                    if let Some(path) = paths.first().and_then(|p| p.to_str()) {
                        desktop.send("addFolder", json!({"kind": kind, "path": path}), cx);
                    }
                }
                Ok(Err(error)) => desktop.notice = error.to_string(),
                _ => {}
            }
            cx.notify();
        });
    })
    .detach();
}

pub fn install(cx: &mut App) {
    cx.on_action(|_: &Hide, cx| cx.hide());
    cx.on_action(|_: &HideOthers, cx| cx.hide_other_apps());
    cx.on_action(|_: &ShowAll, cx| cx.unhide_other_apps());
    cx.on_action(|_: &Minimize, cx| with_desktop(cx, |_, w, _| w.minimize_window()));
    cx.on_action(|_: &ZoomWindow, cx| with_desktop(cx, |_, w, _| w.zoom_window()));
    cx.on_action(|_: &Quit, cx| cx.quit());
    cx.on_action(|_: &CloseWindow, cx| with_desktop(cx, |_, window, _| window.remove_window()));
    cx.on_action(|_: &FullScreen, cx| with_desktop(cx, |_, window, _| window.toggle_fullscreen()));
    cx.on_action(|_: &OpenPlayer, cx| {
        with_desktop(cx, |app, _, cx| {
            app.send("pause", json!({}), cx);
            app.show(Screen::LocalPlayer, cx);
        })
    });
    cx.on_action(|_: &OpenSettings, cx| with_desktop(cx, |app, _, cx| app.open_settings(cx)));
    cx.on_action(|_: &LibraryFolders, cx| with_desktop(cx, |app, _, cx| app.folders(cx)));
    cx.on_action(|_: &FileOrganization, cx| {
        with_desktop(cx, |app, _, cx| app.file_organization(cx))
    });
    cx.on_action(|_: &OtherMedia, cx| with_desktop(cx, |app, _, cx| app.shelf(cx)));
    cx.on_action(|_: &LiveTv, cx| with_desktop(cx, |app, _, cx| app.live_tv(cx)));
    cx.on_action(|_: &Scan, cx| {
        with_desktop(cx, |app, _, cx| {
            if app.can_manage {
                app.send("scan", json!({}), cx);
            } else {
                app.notice = "Sign in with library management permission to scan.".into();
                cx.notify();
            }
        })
    });
    cx.on_action(|_: &AddMovies, cx| add_folder("movies", cx));
    cx.on_action(|_: &AddShows, cx| add_folder("tv", cx));
    cx.on_action(|_: &AddAnime, cx| add_folder("anime", cx));
    cx.on_action(|_: &AddVideos, cx| add_folder("others", cx));
    cx.bind_keys([
        KeyBinding::new("secondary-q", Quit, None),
        KeyBinding::new("secondary-f", OpenSearch, Some("LoomShell")),
        KeyBinding::new("secondary-w", CloseWindow, None),
        KeyBinding::new("secondary-,", OpenSettings, None),
        KeyBinding::new("secondary-shift-o", OpenPlayer, None),
        KeyBinding::new("f11", FullScreen, None),
    ]);
    #[cfg(target_os = "macos")]
    cx.bind_keys([
        KeyBinding::new("cmd-h", Hide, None),
        KeyBinding::new("cmd-alt-h", HideOthers, None),
        KeyBinding::new("cmd-m", Minimize, None),
        KeyBinding::new("ctrl-cmd-f", FullScreen, None),
        KeyBinding::new("cmd-x", Cut, None),
        KeyBinding::new("cmd-c", Copy, None),
        KeyBinding::new("cmd-v", Paste, None),
        KeyBinding::new("cmd-a", SelectAll, None),
        KeyBinding::new("cmd-z", Undo, None),
        KeyBinding::new("cmd-shift-z", Redo, None),
    ]);
    cx.set_menus(vec![
        Menu {
            name: "LoomTV".into(),
            items: vec![
                MenuItem::action("Settings…", OpenSettings),
                MenuItem::separator(),
                #[cfg(target_os = "macos")]
                MenuItem::os_submenu("Services", gpui::SystemMenuType::Services),
                #[cfg(target_os = "macos")]
                MenuItem::separator(),
                #[cfg(target_os = "macos")]
                MenuItem::action("Hide LoomTV", Hide),
                #[cfg(target_os = "macos")]
                MenuItem::action("Hide Others", HideOthers),
                #[cfg(target_os = "macos")]
                MenuItem::action("Show All", ShowAll),
                #[cfg(target_os = "macos")]
                MenuItem::separator(),
                MenuItem::action("Quit LoomTV", Quit),
            ],
        },
        Menu {
            name: "File".into(),
            items: vec![
                MenuItem::action("Local player", OpenPlayer),
                MenuItem::action("Other media", OtherMedia),
                MenuItem::action("Live TV", LiveTv),
                MenuItem::action("Library folders…", LibraryFolders),
                MenuItem::action("Add movies folder…", AddMovies),
                MenuItem::action("Add TV folder…", AddShows),
                MenuItem::action("Add anime folder…", AddAnime),
                MenuItem::action("Add other videos folder…", AddVideos),
                MenuItem::action("Scan library", Scan),
                MenuItem::action("File organization…", FileOrganization),
                MenuItem::separator(),
                MenuItem::action("Close window", CloseWindow),
            ],
        },
        Menu {
            name: "Edit".into(),
            items: vec![
                MenuItem::os_action("Undo", Undo, OsAction::Undo),
                MenuItem::os_action("Redo", Redo, OsAction::Redo),
                MenuItem::separator(),
                MenuItem::os_action("Cut", Cut, OsAction::Cut),
                MenuItem::os_action("Copy", Copy, OsAction::Copy),
                MenuItem::os_action("Paste", Paste, OsAction::Paste),
                MenuItem::os_action("Select all", SelectAll, OsAction::SelectAll),
            ],
        },
        Menu {
            name: "View".into(),
            items: vec![
                MenuItem::action("Search library", OpenSearch),
                MenuItem::separator(),
                MenuItem::action("Toggle Full Screen", FullScreen),
            ],
        },
        #[cfg(target_os = "macos")]
        Menu {
            name: "Window".into(),
            items: vec![
                MenuItem::action("Minimize", Minimize),
                MenuItem::action("Zoom", ZoomWindow),
            ],
        },
    ]);
}
