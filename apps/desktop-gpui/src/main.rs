use crate::appearance::rgb;
mod accounts;
mod appearance;
mod catalog;
mod connections;
mod discover;
mod downloads;
mod file_organization;
mod folders;
mod library;
mod live_tls;
mod live_tv;
#[cfg(all(target_os = "macos", feature = "live-viewer-test"))]
mod live_viewer_test;
mod local_player;
mod media_shelf;
mod menus;
mod metadata_editor;
mod posters;
mod profile_avatar;
mod theme;
mod ui;
mod server;
mod settings;
mod setup;
mod sharing;
mod shell;
mod sidecar;
mod skip_markers;
mod text_field;
mod viewer;

use std::rc::Rc;

#[cfg(target_os = "linux")]
use anyhow::Context as _;
use anyhow::Result;
use gpui::{
    App, Application, Bounds, Context, Div, Entity, IntoElement, Render, Subscription, Window,
    WindowBounds, WindowOptions, canvas, div, prelude::*, px, size,
};
use library::{Library, LibraryAction};
use local_player::LocalPlayer;
use serde_json::json;
use url::Url;
use wry::{NewWindowResponse, Rect, WebView, WebViewBuilder, dpi};

#[derive(Clone, Copy, PartialEq)]
enum Screen {
    Markers,
    Viewer,
    Setup,
    Sharing,
    Library,
    LocalPlayer,
    Administration,
    Account,
    Settings,
    Connections,
    Downloads,
    Folders,
    Organization,
    Shelf,
    LiveTv,
    Metadata,
    Discover,
}

struct Desktop {
    server: Url,
    settings_status: settings::ServerStatus,
    settings_request: u64,
    profile_theme: Option<appearance::ProfileTheme>,
    settings_tab: settings::Tab,
    settings_menu_open: bool,
    can_administer: bool,
    connection: Entity<connections::Connections>,
    _connection_events: Subscription,
    connection_epoch: u64,
    folders: folders::Folders,
    markers: Option<(Entity<skip_markers::Editor>, Subscription)>,
    organization: Option<Entity<file_organization::FileOrganization>>,
    organization_events: Option<Subscription>,
    organization_request: u64,
    can_organize: bool,
    downloads: Option<Entity<downloads::Downloads>>,
    download_events: Option<Subscription>,
    download_monitor: Option<gpui::Task<()>>,
    can_download: bool,
    auto_server: bool,
    setup: Option<Entity<setup::Setup>>,
    setup_events: Option<Subscription>,
    setup_hosted: bool,
    sharing: Option<Entity<sharing::Sharing>>,
    sharing_events: Option<Subscription>,
    sharing_session: usize,
    can_share: bool,
    account: Option<Entity<accounts::Accounts>>,
    account_subscription: Option<Subscription>,
    screen: Screen,
    web: Option<Rc<WebView>>,
    library: Entity<Library>,
    player: Entity<LocalPlayer>,
    discover: Option<Entity<discover::Discover>>,
    desktop_sources: discover::DesktopSources,
    discover_events: Option<Subscription>,
    can_discover: bool,
    scope: String,
    live: Option<Entity<live_tv::LiveTv>>,
    shelf: Option<Entity<media_shelf::MediaShelf>>,
    shelf_subscription: Option<Subscription>,
    live_subscription: Option<Subscription>,
    playback_request: u64,
    playing: Option<(u64, String)>,
    relay_generation: u64,
    editor: Option<Entity<metadata_editor::MetadataEditor>>,
    editor_subscription: Option<Subscription>,
    edit_generation: u64,
    _player_subscription: Subscription,
    notice: String,
    bridge_ready: bool,
    native_playback: bool,
    connecting: bool,
    can_manage: bool,
    session_generation: usize,
    admin: Option<Rc<WebView>>,
    _library_subscription: Subscription,
}

impl Desktop {
    fn new(setting: Result<Option<Url>>, window: &mut Window, cx: &mut Context<Self>) -> Self {
        let (configured, setup_error) = match setting {
            Ok(configured) => (configured, None),
            Err(error) => (None, Some(format!("{error:#}"))),
        };
        let connection = cx.new(connections::Connections::new);
        let connection_events =
            cx.subscribe_in(&connection, window, |this, _, change, window, cx| {
                this.switch_connection(change, window, cx);
            });
        let library = cx.new(Library::new);
        let player = cx.new(LocalPlayer::new);
        let subscription = cx.subscribe(&library, |this, _, action, cx| {
            this.handle_library_action(action, cx);
        });
        let player_subscription =
            cx.subscribe(&player, |this, _, event: &local_player::ServerEvent, cx| {
                if this
                    .playing
                    .as_ref()
                    .is_some_and(|(request, _)| *request == event.request)
                {
                    this.send("nativeStatus", event.detail(), cx);
                }
            });
        let mut desktop = Self {
            settings_status: settings::ServerStatus::default(),
            settings_request: 0,
            profile_theme: None,
            settings_tab: settings::Tab::Profiles,
            settings_menu_open: false,
            can_administer: false,
            connection,
            _connection_events: connection_events,
            connection_epoch: 0,
            setup: None,
            setup_events: None,
            setup_hosted: false,
            sharing: None,
            sharing_events: None,
            sharing_session: 0,
            can_share: false,
            downloads: None,
            download_events: None,
            download_monitor: None,
            can_download: false,
            account: None,
            account_subscription: None,
            folders: folders::Folders::default(),
            auto_server: configured.is_none(),
            server: configured.unwrap_or_else(|| Url::parse("https://127.0.0.1:3948").unwrap()),
            screen: Screen::Viewer,
            web: None,
            library,
            player,
            notice: String::new(),
            discover: None,
            desktop_sources: discover::DesktopSources::default(),
            discover_events: None,
            can_discover: false,
            scope: String::new(),
            live: None,
            live_subscription: None,
            shelf: None,
            shelf_subscription: None,
            markers: None,
            organization: None,
            organization_events: None,
            organization_request: 0,
            can_organize: false,
            playback_request: 0,
            playing: None,
            relay_generation: 0,
            editor: None,
            editor_subscription: None,
            edit_generation: 0,
            _player_subscription: player_subscription,
            bridge_ready: false,
            native_playback: false,
            connecting: false,
            can_manage: false,
            session_generation: 0,
            admin: None,
            _library_subscription: subscription,
        };
        if let Some(error) = setup_error {
            desktop.screen = Screen::Connections;
            desktop
                .connection
                .update(cx, |panel, cx| panel.error(error, cx));
        } else {
            desktop.connect(window, cx);
        }
        desktop
    }

    fn connection_settings(&mut self, cx: &mut Context<Self>) {
        if self.screen == Screen::Connections {
            return;
        }
        self.cancel_pending(cx);
        self.send("pause", json!({}), cx);
        self.connection.update(cx, |panel, cx| {
            panel.sync(&self.server, self.auto_server, self.web.is_some(), cx)
        });
        self.show(Screen::Connections, cx);
    }

    fn switch_connection(
        &mut self,
        change: &connections::ConnectionChange,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        if self.screen != Screen::Connections {
            return;
        }
        self.auto_server = change.automatic;
        if self.server == change.origin && self.web.is_some() && self.bridge_ready {
            if !self.scope.is_empty() {
                self.show(Screen::Library, cx);
                self.send("library", json!({}), cx);
            } else {
                self.show(
                    if self.account.is_some() {
                        Screen::Account
                    } else {
                        Screen::Viewer
                    },
                    cx,
                );
            }
            return;
        }
        self.connection_epoch = self.connection_epoch.wrapping_add(1);
        self.settings_status = settings::ServerStatus::Unknown;
        self.connecting = false;
        self.cancel_pending(cx);
        self.clear_profile(cx);
        self.bridge_ready = false;
        self.native_playback = false;
        self.web.take();
        self.server = change.origin.clone();
        self.show(Screen::Viewer, cx);
        self.open_viewer(window, cx);
    }

    fn connect(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        if self.connecting {
            return;
        }
        self.connecting = true;
        self.notice = "Connecting to Loom Media Server…".into();
        let origin = self.server.clone();
        let epoch = self.connection_epoch;
        let auto = self.auto_server;
        let check = cx.background_executor().spawn(async move {
            let origin = if auto {
                server::find_existing()?
            } else {
                origin
            };
            let info = server::discovery_info(origin.clone())?;
            Ok::<_, anyhow::Error>((origin, info))
        });
        cx.spawn_in(window, async move |this, cx| {
            let result = check.await;
            let _ = this.update_in(cx, |this, window, cx| {
                if this.connection_epoch != epoch {
                    return;
                }
                this.connecting = false;
                match result {
                    Ok((origin, info)) => {
                        this.server = origin;
                        this.settings_status = settings::ServerStatus::Connected(info);
                        if this.screen == Screen::Connections {
                            this.connection
                                .update(cx, |panel, cx| panel.connected(&this.server, cx));
                        }
                        this.open_viewer(window, cx);
                    }
                    Err(error) => {
                        if this.screen != Screen::Connections
                            || !this.connection.read(cx).is_checking()
                        {
                            this.connection_settings(cx);
                            this.connection
                                .update(cx, |panel, cx| panel.error(format!("{error:#}"), cx));
                        }
                    }
                }
                cx.notify();
            });
        })
        .detach();
    }

    fn clear_profile(&mut self, cx: &mut Context<Self>) {
        self.can_administer = false;
        self.sharing = None;
        self.sharing_events = None;
        self.sharing_session = self.sharing_session.wrapping_add(1);
        self.can_share = false;
        self.session_generation = self.session_generation.wrapping_add(1);
        self.edit_generation = self.edit_generation.wrapping_add(1);
        self.relay_generation = self.relay_generation.wrapping_add(1);
        self.scope.clear();
        self.profile_theme = None;
        appearance::set_profile(None);
        self.can_download = false;
        self.can_discover = false;
        self.can_manage = false;
        self.can_organize = false;
        self.markers = None;
        self.organization = None;
        self.organization_events = None;
        self.admin = None;
        self.account = None;
        self.account_subscription = None;
        self.download_events = None;
        self.download_monitor = None;
        self.downloads = None;
        self.discover_events = None;
        self.discover = None;
        self.desktop_sources = discover::DesktopSources::default();
        self.editor_subscription = None;
        self.editor = None;
        self.live_subscription = None;
        self.live = None;
        self.shelf_subscription = None;
        self.shelf = None;
        self.folders = folders::Folders::default();
        self.playing = None;
        self.player.update(cx, |player, cx| player.clear_source(cx));
        self.library.update(cx, |library, cx| {
            library.set_poster_scope("", cx);
            library.set_can_edit_artwork(false, cx);
            library.can_add_folders = false;
            library.avatar = None;
            library.categories = None;
            library.set_can_edit_metadata(false, cx);
            library.set_downloads_enabled(false, cx);
            library.replace(String::new(), Vec::new(), cx);
        });
    }

    fn edit(&mut self, id: &str, cx: &mut Context<Self>) {
        let Some(title) = self.library.read(cx).title(id).cloned() else {
            return;
        };
        self.cancel_pending(cx);
        self.edit_generation += 1;
        let poster_available = self.library.read(cx).can_choose_poster(id);
        let poster_pending = self.library.read(cx).poster_pending(id);
        let form = cx.new(|cx| {
            metadata_editor::MetadataEditor::new(&title, poster_available, poster_pending, cx)
        });
        self.editor_subscription = Some(cx.subscribe(
            &form,
            |this, _, event: &metadata_editor::MetadataAction, cx| match event {
                metadata_editor::MetadataAction::Cancel => this.show(Screen::Library, cx),
                metadata_editor::MetadataAction::ChooseArtwork {
                    id,
                    backdrop,
                    source,
                } => {
                    this.library.update(cx, |lib, cx| match source {
                        Some(source) => {
                            lib.choose_provider_artwork(id.clone(), source.clone(), *backdrop, cx)
                        }
                        None => lib.choose_artwork(id.clone(), *backdrop, cx),
                    });
                }
                metadata_editor::MetadataAction::Save { media_id, metadata } => {
                    this.send(
                        "edit-metadata",
                        json!({"id":media_id,"metadata":metadata,"editor":this.edit_generation}),
                        cx,
                    );
                }
            },
        ));
        if matches!(title.kind.as_str(), "movie" | "series") {
            form.update(cx, |form, cx| form.find_match(cx));
        }
        self.editor = Some(form.clone());
        self.show(Screen::Metadata, cx);
        if let Some(window) = cx.active_window() {
            let _ = window.update(cx, |_, window, cx| form.read(cx).focus(window));
        }
    }

    fn cancel_pending(&mut self, cx: &mut Context<Self>) {
        self.relay_generation += 1;
        if self.screen != Screen::LocalPlayer
            && let Some((request, _)) = self.playing.take()
        {
            self.send("nativeCancel", json!({"request":request}), cx);
        }
    }

    fn check_download_playback(&mut self, cx: &mut Context<Self>) -> Option<std::time::Duration> {
        let id = self.player.read(cx).download_lease()?;
        let remaining = self
            .downloads
            .as_ref()
            .and_then(|downloads| downloads.read(cx).remaining_time(id));
        if remaining.is_none() {
            self.player.update(cx, |player, cx| player.clear_source(cx));
            if self.screen == Screen::LocalPlayer {
                self.show(Screen::Library, cx);
                self.notice = "Access to this download has ended.".into();
            }
        }
        remaining
    }

    fn open_download(
        &mut self,
        path: std::path::PathBuf,
        lease_id: String,
        cx: &mut Context<Self>,
    ) {
        self.show(Screen::LocalPlayer, cx);
        self.player
            .update(cx, |player, cx| player.open_download(path, lease_id, cx));
        self.download_monitor = Some(cx.spawn(async move |this, cx| {
            let interval = std::time::Duration::from_secs(60);
            loop {
                let Ok(Some(remaining)) =
                    this.update(cx, |this, cx| this.check_download_playback(cx))
                else {
                    return;
                };
                gpui::Timer::after(remaining.min(interval)).await;
                if remaining > interval {
                    let _ = this.update(cx, |this, cx| {
                        if this.player.read(cx).download_lease().is_some() {
                            this.send("download-list", json!({}), cx);
                        }
                    });
                }
            }
        }));
    }

    fn file_organization(&mut self, cx: &mut Context<Self>) {
        if !self.can_organize {
            self.notice = "Open a local library with file organization enabled and select an unlocked owner profile.".into();
            cx.notify();
            return;
        }
        if self.organization.is_none() {
            let view = cx.new(file_organization::FileOrganization::new);
            self.organization_events = Some(cx.subscribe(&view, |this, _, action: &file_organization::OrganizationAction, cx| {
                if !this.can_organize || this.screen != Screen::Organization { return; }
                this.organization_request = this.organization_request.wrapping_add(1);
                let generation = this.session_generation;
                let request = this.organization_request;
                match action {
                    file_organization::OrganizationAction::Refresh => {
                        this.send("organization-preview", json!({"generation":generation,"request":request}), cx);
                    }
                    file_organization::OrganizationAction::History { kind, offset } => {
                        this.send("organization-history", json!({"generation":generation,"request":request,"kind":kind,"offset":offset}), cx);
                    }
                    file_organization::OrganizationAction::Original(id) => {
                        this.send("organization-original", json!({"generation":generation,"request":request,"id":id}), cx);
                    }
                    file_organization::OrganizationAction::Batch(id) => {
                        this.send("organization-batch", json!({"generation":generation,"request":request,"id":id}), cx);
                    }
                    file_organization::OrganizationAction::Execute(command) => {
                        this.send("organization-command", json!({"generation":generation,"request":request,"command":command}), cx);
                    }
                }
            }));
            self.organization = Some(view);
        }
        self.cancel_pending(cx);
        self.send("pause", json!({}), cx);
        self.show(Screen::Organization, cx);
        if let Some(view) = &self.organization {
            view.update(cx, |view, cx| view.activate(cx));
        }
    }

    fn sharing(&mut self, cx: &mut Context<Self>) {
        if !self.can_share || self.scope.is_empty() || self.screen == Screen::Sharing {
            return;
        }
        let view = cx.new(sharing::Sharing::new);
        self.sharing_session = self.sharing_session.wrapping_add(1);
        self.sharing_events = Some(cx.subscribe(
            &view,
            |this, _, event: &sharing::SharingAction, cx| {
                if !this.can_share || this.screen != Screen::Sharing {
                    return;
                }
                match event {
                    sharing::SharingAction::Back => this.show(Screen::Library, cx),
                    sharing::SharingAction::Dispatch(command) => {
                        if let Some(action) = command["action"].as_str() {
                            let mut command = command.clone();
                            command["generation"] = this.session_generation.into();
                            command["sharingSession"] = this.sharing_session.into();
                            this.send(action, command, cx);
                        }
                    }
                }
            },
        ));
        self.sharing = Some(view.clone());
        self.cancel_pending(cx);
        self.send("pause", json!({}), cx);
        self.show(Screen::Sharing, cx);
        view.update(cx, |view, cx| view.open(cx));
        if let Some(window) = cx.active_window() {
            let _ = window.update(cx, |_, window, cx| view.read(cx).focus(window));
        }
    }

    fn downloads(&mut self, item: Option<(String, String)>, cx: &mut Context<Self>) {
        if !self.can_download {
            return;
        }
        if self.downloads.is_none() {
            let view =
                cx.new(|cx| downloads::Downloads::new(self.scope.clone(), self.server.clone(), cx));
            self.download_events = Some(cx.subscribe(
                &view,
                |this, _, action: &downloads::DownloadsAction, cx| match action {
                    downloads::DownloadsAction::Open { path, lease_id } => {
                        this.open_download(path.clone(), lease_id.clone(), cx)
                    }
                    downloads::DownloadsAction::Back => this.show(Screen::Library, cx),
                    downloads::DownloadsAction::Request { request, media_id } => this.send(
                        "download-create",
                        json!({"request":request,"mediaId":media_id}),
                        cx,
                    ),
                    downloads::DownloadsAction::Refresh => {
                        this.send("download-list", json!({}), cx)
                    }
                    downloads::DownloadsAction::Revoke { lease_id } => {
                        this.send("download-revoke", json!({"leaseId":lease_id}), cx)
                    }
                },
            ));
            self.downloads = Some(view);
        }
        self.cancel_pending(cx);
        self.send("pause", json!({}), cx);
        self.show(Screen::Downloads, cx);
        if let Some(view) = &self.downloads {
            let catalog = self.library.read(cx).download_catalog();
            view.update(cx, |v, cx| {
                v.set_catalog(catalog, cx);
                v.activate(cx);
                if let Some((id, title)) = item {
                    v.begin(id, title, cx);
                }
            });
            if let Some(win) = cx.active_window() {
                let _ = win.update(cx, |_, w, cx| view.read(cx).focus(w));
            }
        }
    }

    fn shelf(&mut self, cx: &mut Context<Self>) {
        if !self.can_discover {
            return;
        }
        if self.shelf.is_none() {
            let view = cx.new(|cx| media_shelf::MediaShelf::new(self.scope.clone(), cx));
            self.shelf_subscription = Some(cx.subscribe(
                &view,
                |this, _, event: &media_shelf::ShelfAction, cx| match event {
                    media_shelf::ShelfAction::Play(path) => {
                        this.show(Screen::LocalPlayer, cx);
                        this.player
                            .update(cx, |p, cx| p.open_file(path.clone(), cx));
                    }
                },
            ));
            self.shelf = Some(view);
        }
        self.cancel_pending(cx);
        self.send("pause", json!({}), cx);
        self.show(Screen::Shelf, cx);
        if let Some(view) = &self.shelf {
            view.update(cx, |view, cx| view.activate(cx));
        }
    }

    fn live_tv(&mut self, cx: &mut Context<Self>) {
        if !self.can_discover {
            return;
        }
        if self.live.is_none() {
            let live = cx.new(|cx| live_tv::LiveTv::new(self.scope.clone(), cx));
            live.update(cx, |view, cx| {
                view.desktop_sources(&self.desktop_sources, cx)
            });
            self.live_subscription = Some(cx.subscribe(
                &live,
                |this, _, action: &live_tv::LiveTvAction, cx| match action {
                    live_tv::LiveTvAction::Back => this.show(Screen::Library, cx),
                    live_tv::LiveTvAction::DesktopPage {
                        id,
                        offset,
                        request,
                    } => {
                        this.send(
                            "desktop-iptv-channels",
                            json!({"id": id, "offset": offset, "request": request}),
                            cx,
                        );
                    }
                    live_tv::LiveTvAction::Play { url, title } => this.start_relay(
                        discover::StreamChoice {
                            source: url.clone().into(),
                            title: title.clone(),
                            subtitles: None,
                            subtitle_key: None,
                        },
                        cx,
                    ),
                },
            ));
            self.live = Some(live);
        }
        self.cancel_pending(cx);
        self.send("pause", json!({}), cx);
        self.show(Screen::LiveTv, cx);
        self.send("desktop-media-sources", json!({}), cx);
        if let Some(live) = &self.live {
            live.update(cx, |view, cx| view.activate(cx));
            if let Some(win) = cx.active_window() {
                let _ = win.update(cx, |_, w, cx| live.read(cx).focus(w));
            }
        }
    }

    fn discover(&mut self, cx: &mut Context<Self>) {
        if !self.can_discover {
            return;
        }
        if self.discover.is_none() {
            let view = cx.new(|cx| discover::Discover::new(self.scope.clone(), cx));
            view.update(cx, |view, cx| {
                view.desktop_sources(&self.desktop_sources, cx)
            });
            self.discover_events = Some(cx.subscribe(
                &view,
                |this, _, choice: &discover::StreamChoice, cx| {
                    if this.can_discover && this.screen == Screen::Discover {
                        this.start_relay(choice.clone(), cx);
                    }
                },
            ));
            self.discover = Some(view);
        }
        self.cancel_pending(cx);
        self.send("pause", json!({}), cx);
        self.show(Screen::Discover, cx);
        self.send("desktop-media-sources", json!({}), cx);
        if let Some(view) = &self.discover {
            view.update(cx, |v, cx| v.activate(cx));
            if let Some(win) = cx.active_window() {
                let _ = win.update(cx, |_, w, cx| view.read(cx).focus(w));
            }
        }
    }

    fn start_relay(&mut self, choice: discover::StreamChoice, cx: &mut Context<Self>) {
        self.relay_generation += 1;
        let generation = self.relay_generation;
        let source_screen = self.screen;
        let discover::StreamChoice {
            source,
            title,
            subtitles,
            subtitle_key,
        } = choice;
        let job = cx
            .background_executor()
            .spawn(async move { sidecar::PlaybackRelay::start(&source) });
        self.notice = "Opening stream…".into();
        cx.notify();
        cx.spawn(async move |this, cx| {
            let result = job.await;
            let _ = this.update(cx, |this, cx| {
                if generation != this.relay_generation || this.screen != source_screen {
                    return;
                }
                match result.and_then(|relay| {
                    this.player.update(cx, |player, cx| {
                        player.open_relay(relay, title, subtitles, subtitle_key, cx)
                    })
                }) {
                    Ok(()) => this.show(Screen::LocalPlayer, cx),
                    Err(_) => this.notice = "The stream could not be opened.".into(),
                }
                cx.notify();
            });
        })
        .detach();
    }

    fn show(&mut self, screen: Screen, cx: &mut Context<Self>) {
        if screen != Screen::Markers {
            self.markers = None;
        }
        self.settings_menu_open = false;
        if self.screen == Screen::Sharing && screen != Screen::Sharing {
            self.sharing = None;
            self.sharing_events = None;
            self.sharing_session = self.sharing_session.wrapping_add(1);
        }
        if self.screen == Screen::Connections && screen != Screen::Connections {
            self.connection.update(cx, |panel, cx| panel.cancel(cx));
        }
        if self.screen == Screen::Shelf
            && screen != Screen::Shelf
            && let Some(view) = &self.shelf
        {
            view.update(cx, |view, cx| view.deactivate(cx));
        }
        if self.screen == Screen::LocalPlayer && screen != Screen::LocalPlayer {
            self.player.update(cx, |player, cx| player.deactivate(cx));
        }
        if matches!(self.screen, Screen::Discover | Screen::LiveTv) && self.screen != screen {
            self.relay_generation = self.relay_generation.wrapping_add(1);
        }
        if self.screen == Screen::Discover
            && screen != Screen::Discover
            && let Some(view) = &self.discover
        {
            view.update(cx, |view, _| view.deactivate());
        }
        if let Some(admin) = &self.admin {
            let _ = admin.set_visible(screen == Screen::Administration);
        }
        self.screen = screen;
        self.notice.clear();
        if let Some(web) = &self.web {
            if screen != Screen::Viewer {
                let _ = web.focus_parent();
            }
            if let Err(error) = web.set_visible(screen == Screen::Viewer) {
                self.notice = error.to_string();
            }
            if screen == Screen::Viewer {
                let _ = web.focus();
            }
        }
        cx.notify();
    }

    fn send(&mut self, action: &str, data: serde_json::Value, cx: &mut Context<Self>) {
        let mut detail = data;
        detail["action"] = action.into();
        let script =
            format!("window.dispatchEvent(new CustomEvent('loom-desktop', {{detail:{detail}}}))");
        if let Some(web) = &self.web
            && let Err(error) = web.evaluate_script(&script)
        {
            self.notice = error.to_string();
        }
        cx.notify();
    }

    fn handle_library_action(&mut self, action: &LibraryAction, cx: &mut Context<Self>) {
        match action {
            LibraryAction::AddFolder(kind) => menus::pick_folder(kind, self, cx),
            LibraryAction::LiveTv => self.live_tv(cx),
            LibraryAction::Downloads => self.downloads(None, cx),
            LibraryAction::Download { id, title } => {
                self.downloads(Some((id.clone(), title.clone())), cx)
            }
            LibraryAction::LoadPoster { id, request, backdrop } => self.send(
                if *backdrop { "backdrop" } else { "poster" },
                json!({"id":id,"request":request,"generation":self.session_generation}),
                cx,
            ),
            LibraryAction::SavePoster { id, request, image, backdrop } => self.send(
                if *backdrop { "save-backdrop" } else { "save-poster" },
                json!({"id":id,"request":request,"image":image,"generation":self.session_generation}),
                cx,
            ),
            LibraryAction::PosterStatus { id, pending, message } => {
                if let Some(form) = &self.editor
                    && form.read(cx).media_id() == id
                {
                    form.update(cx, |form, cx| form.poster_status(*pending, message.clone(), cx));
                }
            }
            LibraryAction::EditMarkers(id) => self.open_markers(id,cx),
            LibraryAction::EditMetadata(id) => self.edit(id, cx),
            LibraryAction::Play(id) => {
                if !self.native_playback {
                    self.show(Screen::Viewer, cx);
                    self.send("play", json!({"id":id}), cx);
                    return;
                }
                self.cancel_pending(cx);
                self.playback_request += 1;
                self.playing = Some((self.playback_request, id.clone()));
                self.send(
                    "nativePlay",
                    json!({"id":id,"request":self.playback_request}),
                    cx,
                );
                // Electron opens the player straight away and shows its own loader;
                // no status text in the library.
            }
            LibraryAction::Refresh => {
                self.library.update(cx, |lib, cx| lib.clear_posters(cx));
                self.send("library", json!({}), cx);
            }
            LibraryAction::SetList { id, kind, enabled } => {
                self.send("list", json!({"id":id,"kind":kind,"saved":enabled}), cx)
            }
            LibraryAction::SetWatchlist { id, saved } => {
                self.send("watchlist", json!({"id": id, "saved": saved}), cx)
            }
            LibraryAction::SetWatched { ids, reset_progress, enabled } => {
                self.send("watched", json!({"ids":ids,"resetProgress":reset_progress,"saved":enabled}), cx)
            }
            other => {
                self.show(Screen::Viewer, cx);
                match other {
                    LibraryAction::Detail(id) => self.send("detail", json!({"id": id}), cx),
                    LibraryAction::Profiles => self.send("profiles", json!({}), cx),
                    LibraryAction::Search => self.send("search", json!({}), cx),
                    _ => {}
                }
            }
        }
    }

    fn button(
        label: &'static str,
        cx: &mut Context<Self>,
        action: impl Fn(&mut Self, &mut Window, &mut Context<Self>) + Clone + 'static,
    ) -> impl IntoElement {
        let keyboard = action.clone();
        div()
            .id(label)
            .focusable()
            .tab_stop(true)
            .px_3()
            .py_1()
            .rounded_md()
            .cursor_pointer()
            .hover(|s| s.bg(rgb(0x303a49)))
            .focus(|s| s.bg(rgb(0x303a49)))
            .on_key_down(
                cx.listener(move |this, event: &gpui::KeyDownEvent, window, cx| {
                    if matches!(event.keystroke.key.as_str(), "enter" | "space") {
                        keyboard(this, window, cx);
                        cx.stop_propagation();
                    }
                }),
            )
            .on_click(cx.listener(move |this, _, window, cx| action(this, window, cx)))
            .child(label)
    }

    fn administration(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        if self.web.is_none() {
            self.notice =
                "Connect to Loom Media Server to open advanced server administration.".into();
            cx.notify();
            return;
        }
        self.cancel_pending(cx);
        self.send("pause", json!({}), cx);
        if self.admin.is_none() {
            let origin = self.server.origin();
            let view = WebViewBuilder::new()
                .with_incognito(true)
                .with_devtools(false)
                .with_navigation_handler(move |address| {
                    Url::parse(&address).is_ok_and(|u| u.origin() == origin)
                })
                .with_new_window_req_handler(|_, _| NewWindowResponse::Deny)
                .build_as_child(window);
            match view {
                Ok(web) => {
                    if let Err(error) = live_tls::load(&web, &self.server.join("admin/").unwrap()) {
                        self.notice = format!("Could not load server administration. {error}");
                        cx.notify();
                        return;
                    }
                    self.admin = Some(Rc::new(web));
                }
                Err(error) => {
                    self.notice = format!("Could not open advanced server administration. {error}");
                    cx.notify();
                    return;
                }
            }
        }
        self.show(Screen::Administration, cx);
    }

    fn web_panel(&self, web: Option<Rc<WebView>>) -> Div {
        let panel = div().flex_1().min_h_0().relative();
        let Some(web) = web else { return panel };
        panel.child(
            canvas(
                move |bounds, _, _| {
                    let x: f32 = bounds.origin.x.into();
                    let y: f32 = bounds.origin.y.into();
                    let width: f32 = bounds.size.width.into();
                    let height: f32 = bounds.size.height.into();
                    let _ = web.set_bounds(Rect {
                        position: dpi::LogicalPosition::new(x, y).into(),
                        size: dpi::LogicalSize::new(width.max(1.), height.max(1.)).into(),
                    });
                },
                |_, _, _, _| {},
            )
            .size_full(),
        )
    }
}

impl Render for Desktop {
    fn render(&mut self, window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        window.set_rem_size(px(appearance::text_size()));
        let content = match self.screen {
            Screen::Downloads => div()
                .flex_1()
                .min_h_0()
                .flex()
                .flex_col()
                .children(self.downloads.clone())
                .into_any_element(),
            Screen::Folders => self.folder_page(cx).into_any_element(),
            Screen::Organization => div()
                .flex_1()
                .min_h_0()
                .flex()
                .flex_col()
                .children(self.organization.clone())
                .into_any_element(),
            Screen::Account => div()
                .flex_1()
                .min_h_0()
                .flex()
                .flex_col()
                .children(self.account.clone())
                .into_any_element(),
            Screen::Settings => self.settings_page(cx).into_any_element(),
            Screen::Connections => self.connection.clone().into_any_element(),
            Screen::Shelf => div()
                .flex_1()
                .min_h_0()
                .flex()
                .flex_col()
                .children(self.shelf.clone())
                .into_any_element(),
            Screen::LiveTv => div()
                .flex_1()
                .min_h_0()
                .flex()
                .flex_col()
                .children(self.live.clone())
                .into_any_element(),
            Screen::Markers => div()
                .flex_1()
                .min_h_0()
                .flex()
                .flex_col()
                .children(self.markers.as_ref().map(|(view, _)| view.clone()))
                .into_any_element(),
            Screen::Metadata => div()
                .flex_1()
                .min_h_0()
                .flex()
                .flex_col()
                .children(self.editor.clone())
                .into_any_element(),
            Screen::Discover => div()
                .flex_1()
                .min_h_0()
                .flex()
                .flex_col()
                .children(self.discover.clone())
                .into_any_element(),
            Screen::Setup => div()
                .flex_1()
                .min_h_0()
                .flex()
                .flex_col()
                .children(self.setup.clone())
                .into_any_element(),
            Screen::Sharing => div()
                .flex_1()
                .min_h_0()
                .flex()
                .flex_col()
                .children(self.sharing.clone())
                .into_any_element(),
            Screen::Viewer => self.web_panel(self.web.clone()).into_any_element(),
            Screen::Administration => self.web_panel(self.admin.clone()).into_any_element(),
            Screen::Library => self.library.clone().into_any_element(),
            Screen::LocalPlayer => self.player.clone().into_any_element(),
        };
        self.desktop_shell(content, cx)
    }
}

fn main() -> Result<()> {
    #[cfg(all(target_os = "macos", feature = "live-viewer-test"))]
    if std::env::args().any(|arg| arg == "--test-live-viewer") {
        return live_viewer_test::run();
    }
    appearance::load();
    let server = connections::startup();
    local_player::prepare_runtime_environment()?;
    #[cfg(target_os = "linux")]
    gtk::init().context("The GPUI client requires an X11 display and WebKitGTK")?;
    Application::new()
        .with_assets(shell::Icons)
        .run(move |cx: &mut App| {
            menus::install(cx);
            let bounds = Bounds::centered(None, size(px(1280.), px(800.)), cx);
            cx.on_window_closed(|cx| {
                if cx.windows().is_empty() {
                    cx.quit();
                }
            })
            .detach();
            #[cfg(target_os = "linux")]
            cx.spawn(async move |_| {
                loop {
                    while gtk::events_pending() {
                        gtk::main_iteration_do(false);
                    }
                    gpui::Timer::after(std::time::Duration::from_millis(16)).await;
                }
            })
            .detach();
            cx.open_window(
                WindowOptions {
                    window_bounds: Some(WindowBounds::Windowed(bounds)),
                    window_min_size: Some(size(px(1180.), px(768.))),
                    titlebar: Some(gpui::TitlebarOptions {
                        title: Some("Loom".into()),
                        appears_transparent: cfg!(target_os = "macos"),
                        traffic_light_position: Some(gpui::point(px(16.), px(16.))),
                    }),
                    ..Default::default()
                },
                move |window, cx| {
                    window.set_window_title("Loom");
                    cx.new(|cx| Desktop::new(server, window, cx))
                },
            )
            .expect("open the Loom GPUI window");
        });
    Ok(())
}
