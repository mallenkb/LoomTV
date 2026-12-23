use super::*;
use crate::catalog::Title;
use serde::Deserialize;
use std::cell::Cell;
use wry::PageLoadEvent;

#[derive(Deserialize)]
#[serde(tag = "type", rename_all = "lowercase")]
enum Message {
    Clear,
    Ready {
        #[serde(default, rename = "nativePlayback")]
        native_playback: bool,
    },
    #[serde(skip_deserializing)]
    Navigation,
    #[serde(skip_deserializing)]
    ViewerLoaded,
    DesktopAppearance {
        scope: String,
        appearance: appearance::ProfileTheme,
    },
    DesktopMediaSources {
        scope: String,
        #[serde(flatten)]
        sources: discover::DesktopSources,
    },
    DesktopIptvPage {
        scope: String,
        request: u64,
        page: Option<live_tv::DesktopPage>,
        error: Option<String>,
    },
    SetupState {
        state: setup::SetupState,
    },
    SharingResult {
        generation: usize,
        #[serde(rename = "sharingSession")]
        sharing_session: usize,
        #[serde(flatten)]
        reply: sharing::Reply,
    },
    Account {
        profiles: Option<Vec<accounts::Profile>>,
    },
    AccountError {
        message: String,
    },
    ProfileLimits {
        id: String,
        limits: accounts::Limits,
        saved: bool,
    },
    Poster {
        generation: usize,
        id: String,
        request: u64,
        image: Option<String>,
        #[serde(default)]
        sources: Vec<String>,
        backdrop: bool,
        #[serde(default)]
        retry: bool,
    },
    PosterResult {
        generation: usize,
        id: String,
        request: u64,
        error: Option<String>,
    },
    NativeEpisode {
        request: u64,
        id: String,
    },
    SkipMarkers {
        request: u64,
        record: Option<skip_markers::Record>,
        error: Option<String>,
    },
    FolderAdded,
    Folders {
        roots: Vec<folders::Root>,
        status: String,
    },
    Catalog {
        profile: String,
        items: Vec<Title>,
        #[serde(default, rename = "reducedMotion")]
        reduced_motion: bool,
        #[serde(default, rename = "featuredHero")]
        featured_hero: bool,
        #[serde(default, rename = "providerBadges")]
        provider_badges: bool,
        #[serde(default,rename="progressUnavailable")]
        progress_unavailable:bool,
        #[serde(default)]
        dismissed: std::collections::HashMap<String,(f64,f64)>,
        #[serde(default, rename = "avatarKey")]
        avatar_key: Option<String>,
        #[serde(default, rename = "colorKey")]
        color_key: Option<String>,
        #[serde(default, rename = "folderKinds")]
        folder_kinds: Option<Vec<String>>,
        #[serde(default)]
        manage: bool,
        #[serde(default)]
        discover: bool,
        #[serde(default)]
        edit: bool,
        #[serde(default)]
        artwork: bool,
        #[serde(default)]
        scope: String,
        #[serde(default)]
        downloads: bool,
        #[serde(default)]
        organize: bool,
        #[serde(default)]
        sharing: bool,
        #[serde(default)]
        administer: bool,
        #[serde(default)]
        markers: bool,
    },
    Organization {
        generation: usize,
        request: u64,
        preview: Option<file_organization::OrganizationPreview>,
        history: Option<file_organization::HistoryPage>,
        original: Option<file_organization::OriginalPreview>,
        error: Option<String>,
        result: Option<String>,
    },
    MetadataResult {
        editor: u64,
        error: Option<String>,
    },
    NativeSource {
        #[serde(flatten)]
        source: local_player::ServerSource,
    },
    NativeFallback {
        request: u64,
    },
    DownloadLease {
        request: u64,
        lease: downloads::DownloadLease,
    },
    DownloadList {
        leases: Vec<downloads::RemoteLease>,
    },
    DownloadError {
        request: u64,
        error: String,
    },
    DownloadRevoke {
        #[serde(rename = "leaseId")]
        lease_id: String,
        error: Option<String>,
    },
    NativeClosed {
        request: u64,
    },
    Notice {
        message: String,
    },
    Error {
        message: String,
    },
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum BridgePage {
    Viewer,
    Setup,
    Other,
}

impl BridgePage {
    fn from_path(path: &str) -> Self {
        match path {
            "/app" | "/app/" => Self::Viewer,
            "/setup/" => Self::Setup,
            _ => Self::Other,
        }
    }
}

impl Desktop {
    pub(super) fn open_viewer(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        self.setup = None;
        self.setup_events = None;
        self.setup_hosted = false;
        let (tx, rx) = async_channel::unbounded();
        let reset = tx.clone();
        let origin = self.server.origin();
        let allowed = origin.clone();
        let load_origin = origin.clone();
        let page = Rc::new(Cell::new(None));
        let loaded_page = page.clone();
        let url = self.server.join("app/").expect("valid server origin");
        let view = WebViewBuilder::new()
            .with_incognito(true)
            .with_devtools(false)
            .with_visible(self.screen == Screen::Viewer)
            .with_autoplay(true)
            .with_initialization_script(concat!(
                "if (window === window.top) window.__loomGpui = true;\n",
                include_str!("../setup-bridge.js"),
            ))
            .with_navigation_handler(move |address| Url::parse(&address).is_ok_and(|u| u.origin() == allowed))
            .with_new_window_req_handler(|_, _| NewWindowResponse::Deny)
            .with_on_page_load_handler(move |phase, address| {
                let current = Url::parse(&address).ok()
                    .filter(|url| url.origin() == load_origin)
                    .map_or(BridgePage::Other, |url| BridgePage::from_path(url.path()));
                loaded_page.set(Some(current));
                if matches!(phase, PageLoadEvent::Started) {
                    let _ = reset.try_send(Message::Navigation);
                } else if current == BridgePage::Viewer {
                    let _ = reset.try_send(Message::ViewerLoaded);
                }
            })
            .with_ipc_handler(move |request| {
                let Ok(uri) = Url::parse(&request.uri().to_string()) else { return; };
                if uri.origin() != origin { return; }
                // Some WebView message URLs carry only the origin. In that case
                // the committed top-level page still determines the valid bridge.
                let current = page.get();
                let source = if uri.path() == "/" {
                    current.unwrap_or(BridgePage::Other)
                } else {
                    BridgePage::from_path(uri.path())
                };
                if source == BridgePage::Other || current.is_some_and(|current| current != source) { return; }
                let setup_page = source == BridgePage::Setup;
                let message = if request.body().len() > 64 * 1024 * 1024 {
                    Message::Error { message: "This catalog is too large for the native library. Browse it in the viewer.".into() }
                } else if let Ok(message) = serde_json::from_str(request.body()) {
                    message
                } else { return };
                if setup_page != matches!(&message, Message::SetupState { .. }) { return; }
                let _ = tx.try_send(message);
            })
            .build_as_child(window);
        let view = match view {
            Ok(view) => Rc::new(view),
            Err(error) => {
                self.notice = format!("Could not open the server viewer. {error}");
                return;
            }
        };
        self.web = Some(view.clone());
        let sub = cx.subscribe(&self.library, |this, _, event: &library::ViewerEvent, cx| match event {
            library::ViewerEvent::DismissResume(id,position,updated) => this.send("dismiss-resume",json!({ "id":id,"position":position,"updated":updated,"scope":this.scope }),cx),
            library::ViewerEvent::Load{id,request,kind} => this.send("display-art",json!({ "id":id,"request":request,"kind":kind,"generation":this.session_generation }),cx),
            library::ViewerEvent::Cancel(request) => this.send("cancel-art",json!({ "request":request }),cx),
        });
        self.library.update(cx, |lib,_| lib.dismiss_subscription = Some(sub));
        self.notice.clear();
        let epoch = self.connection_epoch;
        // On the live Electron library, the viewer's first navigation exchanges
        // Electron's handoff token for its owner session (a cookie WebKit stores
        // from the response), then redirects to /app/. No sign-in page.
        let loaded = match crate::server::desktop_handoff_token(&self.server) {
            Some(token) => {
                let mut headers = reqwest::header::HeaderMap::new();
                match (
                    self.server.join("api/v1/auth/desktop-handoff"),
                    reqwest::header::HeaderValue::from_str(&token),
                ) {
                    (Ok(handoff), Ok(value)) => {
                        headers.insert("x-loomtv-desktop-handoff", value);
                        crate::live_tls::load_with_headers(&view, &handoff, headers)
                    }
                    _ => crate::live_tls::load(&view, &url),
                }
            }
            None => crate::live_tls::load(&view, &url),
        };
        if let Err(error) = loaded {
            self.notice = format!("Could not load the server viewer. {error}");
        }
        let _ = epoch;
        let native_window = window.window_handle();
        cx.spawn(async move |this, cx| {
            while let Ok(message) = rx.recv().await {
                if this
                    .update(cx, |this, cx| {
                        if this.connection_epoch != epoch {
                            return;
                        }
                        this.handle_message(message, native_window, cx);
                        cx.notify();
                    })
                    .is_err()
                {
                    break;
                }
            }
        })
        .detach();
    }

    fn handle_message(
        &mut self,
        message: Message,
        native_window: gpui::AnyWindowHandle,
        cx: &mut Context<Self>,
    ) {
        let this = self;
        match message {
            Message::SetupState { state } => {
                if this.setup_hosted {
                    return;
                }
                if let Some(view) = &this.setup {
                    view.update(cx, |view, cx| view.update_state(state, cx));
                } else {
                    let local = match this.server.host() {
                        Some(url::Host::Ipv4(ip)) => ip.is_loopback(),
                        Some(url::Host::Ipv6(ip)) => ip.is_loopback(),
                        Some(url::Host::Domain(host)) => host == "localhost",
                        None => false,
                    };
                    let view = cx.new(|cx| setup::Setup::new(state, local, cx));
                    this.setup_events = Some(cx.subscribe(&view, |this, _, action: &setup::SetupAction, cx| {
                                    if this.screen != Screen::Setup { return; }
                                    match action {
                                        setup::SetupAction::Hosted => {
                                            this.setup_hosted = true;
                                            this.show(Screen::Viewer, cx);
                                        }
                                        setup::SetupAction::Submit(detail) => if let Some(web) = &this.web {
                                            let script = format!("if (location.pathname === '/setup/') window.dispatchEvent(new CustomEvent('loom-setup', {{detail:{detail}}}));");
                                            if let Err(error) = web.evaluate_script(&script) { this.notice = error.to_string(); cx.notify(); }
                                        }
                                    }
                                }));
                    this.setup = Some(view);
                }
                if this.screen == Screen::Viewer {
                    this.show(Screen::Setup, cx);
                    if let Some(view) = this.setup.clone() {
                        let _ =
                            native_window.update(cx, |_, window, cx| view.read(cx).focus(window));
                    }
                }
            }
            Message::DesktopAppearance { scope, appearance } => {
                if this.scope == format!("{}|{}", this.server.as_str(), scope) {
                    appearance::set_profile(Some(&appearance));
                    this.profile_theme = Some(appearance);
                    cx.refresh_windows();
                }
            }
            Message::DesktopMediaSources { scope, sources } => {
                if this.can_discover && this.scope == format!("{}|{scope}", this.server.as_str()) {
                    if let Some(view) = &this.discover {
                        view.update(cx, |view, cx| view.desktop_sources(&sources, cx));
                    }
                    if let Some(view) = &this.live {
                        view.update(cx, |view, cx| view.desktop_sources(&sources, cx));
                    }
                    this.desktop_sources = sources;
                }
            }
            Message::DesktopIptvPage {
                scope,
                request,
                page,
                error,
            } => {
                if this.can_discover
                    && this.scope == format!("{}|{scope}", this.server.as_str())
                    && let Some(view) = &this.live
                {
                    view.update(cx, |view, cx| view.desktop_page(request, page, error, cx));
                }
            }
            Message::ViewerLoaded => {
                this.setup = None;
                this.setup_events = None;
                this.setup_hosted = false;
                // Older Loom v1 hosts supply an earlier viewer. Use the bundled viewer at
                // the already verified Loom origin so relative API calls retain its session.
                if let Some(web) = &this.web {
                    let viewer = include_str!("../../server/src/web-app.html").replace(
                        "null; /* GPUI client integration */",
                        include_str!("../viewer-bridge.js"),
                    );
                    let html = serde_json::to_string(&viewer).unwrap();
                    let origin =
                        serde_json::to_string(&this.server.origin().ascii_serialization()).unwrap();
                    let script = format!(
                        "if (location.origin === {origin} && ['/app','/app/'].includes(location.pathname) && !window.__loomNativeViewer && !window.__loomInstalledViewer) {{document.open(); window.__loomGpui=true; window.__loomInstalledViewer=true; document.write({html}); document.close();}}"
                    );
                    if let Err(error) = web.evaluate_script(&script) {
                        this.notice = error.to_string();
                    }
                }
            }
            Message::Account { profiles } => {
                let form = cx.new(|cx| accounts::Accounts::new(profiles, cx));
                this.account_subscription = Some(cx.subscribe(
                    &form,
                    |this, _, action: &accounts::Action, cx| match action {
                        accounts::Action::Viewer => this.show(Screen::Viewer, cx),
                        accounts::Action::Submit(value) => {
                            if let Some(action) = value["action"].as_str() {
                                this.send(action, value.clone(), cx)
                            }
                        }
                    },
                ));
                this.account = Some(form);
                if matches!(
                    this.screen,
                    Screen::Viewer | Screen::Library | Screen::Account
                ) {
                    this.show(Screen::Account, cx);
                }
            }
            Message::ProfileLimits { id, limits, saved } => {
                if let Some(form) = &this.account {
                    form.update(cx, |form, cx| form.set_limits(id, limits, saved, cx));
                }
            }
            Message::AccountError { message } => {
                if let Some(form) = &this.account {
                    form.update(cx, |f, cx| f.failed(message, cx));
                }
            }
            Message::Ready { native_playback } => {
                this.bridge_ready = true;
                this.native_playback = native_playback;
            }
            Message::Clear | Message::Navigation => {
                this.clear_profile(cx);
                if matches!(message, Message::Navigation) {
                    this.bridge_ready = false;
                    this.native_playback = false;
                }
                if !matches!(
                    this.screen,
                    Screen::LocalPlayer | Screen::Connections | Screen::Settings
                ) {
                    this.show(Screen::Viewer, cx);
                }
            }
            Message::SharingResult {
                generation,
                sharing_session,
                reply,
            } => {
                if generation == this.session_generation
                    && sharing_session == this.sharing_session
                    && this.screen == Screen::Sharing
                    && this.can_share
                    && let Some(view) = &this.sharing
                {
                    view.update(cx, |view, cx| view.apply(reply, cx));
                }
            }
            Message::Catalog {
                profile,
                items, reduced_motion, featured_hero, provider_badges, progress_unavailable, dismissed,
                manage,
                discover,
                edit,
                artwork,
                scope,
                downloads,
                organize,
                sharing,
                administer,
                markers,
                avatar_key,
                color_key,
                folder_kinds,
            } => {
                let scope = format!("{}|{}", this.server.as_str(), scope);
                if scope != this.scope || !organize {
                    this.organization = None;
                    this.organization_events = None;
                    this.organization_request = this.organization_request.wrapping_add(1);
                    if this.screen == Screen::Organization {
                        this.show(Screen::Library, cx);
                    }
                }
                if scope != this.scope && !this.scope.is_empty() {
                    this.clear_profile(cx);
                    if !matches!(this.screen, Screen::Connections | Screen::Settings) {
                        this.show(Screen::Library, cx);
                    }
                }
                this.can_organize = organize;
                if scope != this.scope || !downloads {
                    this.downloads = None;
                    this.download_events = None;
                    if this.screen == Screen::Downloads {
                        this.show(Screen::Library, cx);
                    }
                }
                this.can_download = downloads;
                this.library
                    .update(cx, |lib, cx| lib.set_downloads_enabled(downloads, cx));
                if scope != this.scope || !discover {
                    this.desktop_sources = discover::DesktopSources::default();
                    this.live = None;
                    this.live_subscription = None;
                    this.discover = None;
                    this.discover_events = None;
                    this.shelf = None;
                    this.shelf_subscription = None;
                    this.relay_generation += 1;
                    if matches!(
                        this.screen,
                        Screen::Discover | Screen::LiveTv | Screen::Shelf
                    ) {
                        this.show(Screen::Library, cx);
                    }
                    if this.player.read(cx).has_relay_source() {
                        this.show(Screen::Library, cx);
                    }
                }
                this.can_share = sharing;
                if !sharing && this.screen == Screen::Sharing {
                    this.show(Screen::Library, cx);
                }
                this.scope = scope;
                this.library
                    .update(cx, |lib, cx| lib.set_poster_scope(&this.scope, cx));
                this.can_discover = discover;
                this.library.update(cx, |lib, _| {
                    lib.avatar = Some(crate::profile_avatar::image(
                        avatar_key.as_deref().unwrap_or_default(),
                        color_key.as_deref().unwrap_or_default(),
                    ));
                    lib.categories = folder_kinds;
                    lib.reduced_motion = reduced_motion;
                    lib.featured_hero = featured_hero;
                    lib.provider_badges = provider_badges;
                    lib.dismissed = dismissed;
                });
                this.library.update(cx, |lib, cx| {
                    lib.can_add_folders = manage;
                    lib.set_can_edit_metadata(edit, cx)
                });
                this.library
                    .update(cx, |lib, cx| lib.set_can_edit_artwork(artwork, cx));
                if !manage {
                    this.folders = folders::Folders::default();
                    if this.screen == Screen::Folders {
                        this.show(Screen::Library, cx);
                    }
                }
                if !edit && this.editor.is_some() {
                    this.edit_generation = this.edit_generation.wrapping_add(1);
                    this.editor = None;
                    this.editor_subscription = None;
                    if this.screen == Screen::Metadata {
                        this.show(Screen::Library, cx);
                    }
                }
                this.library
                    .update(cx, |lib, _| lib.markers_enabled = edit && markers);
                if (!edit || !markers) && this.screen == Screen::Markers {
                    this.show(Screen::Library, cx);
                }
                this.can_manage = manage;
                this.can_administer = administer;
                this.library
                    .update(cx, |lib, cx| {
                        lib.replace(profile, items, cx);
                        if progress_unavailable { lib.set_status("Could not load watch progress.".into(),cx); }
                    });
                if let Some(form) = &this.editor {
                    let available = this
                        .library
                        .read(cx)
                        .can_choose_poster(form.read(cx).media_id());
                    form.update(cx, |form, cx| form.set_poster_available(available, cx));
                }
                if let Some(view) = &this.downloads {
                    let catalog = this.library.read(cx).download_catalog();
                    view.update(cx, |v, cx| v.set_catalog(catalog, cx));
                }
                this.check_download_playback(cx);
                if matches!(this.screen, Screen::Library | Screen::Viewer) {
                    this.show(Screen::Library, cx);
                    let lib = this.library.clone();
                    let _ = native_window.update(cx, |_, window, cx| lib.read(cx).focus(window));
                }
            }
            Message::Poster {
                generation,
                id,
                request,
                image,
                sources,
                backdrop, retry,
            } => {
                if generation == this.session_generation && !this.scope.is_empty() {
                    this.library.update(cx, |lib, cx| {
                        lib.apply_server_poster(id, request, image, sources, backdrop, retry, cx)
                    });
                }
            }
            Message::PosterResult {
                generation,
                id,
                request,
                error,
            } => {
                if generation == this.session_generation && !this.scope.is_empty() {
                    this.library.update(cx, |lib, cx| {
                        lib.finish_poster_upload(id, request, error, cx)
                    });
                }
            }
            Message::Organization {
                generation,
                request,
                preview,
                history,
                original,
                error,
                result,
            } => {
                if this.can_organize
                    && this.screen == Screen::Organization
                    && generation == this.session_generation
                    && request == this.organization_request
                    && let Some(view) = &this.organization
                {
                    view.update(cx, |view, cx| {
                        if let Some(preview) = preview {
                            view.set_preview(preview, cx);
                        } else if let Some(history) = history {
                            view.append_history(history, cx);
                        } else if let Some(original) = original {
                            view.set_original(original, cx);
                        } else if let Some(error) = error {
                            view.set_error(error, cx);
                        } else if let Some(result) = result {
                            view.complete(result, cx);
                        }
                    });
                }
            }
            Message::DownloadLease { request, lease } => {
                if let Some(view) = &this.downloads {
                    view.update(cx, |v, cx| v.accept_lease(request, lease, cx));
                }
            }
            Message::DownloadList { leases } => {
                if let Some(view) = &this.downloads {
                    view.update(cx, |v, cx| v.receive_list(leases, cx));
                }
                this.check_download_playback(cx);
            }
            Message::DownloadError { request, error } => {
                if let Some(view) = &this.downloads {
                    view.update(cx, |v, cx| v.request_failed(request, error, cx));
                }
            }
            Message::DownloadRevoke { lease_id, error } => {
                if let Some(view) = &this.downloads {
                    view.update(cx, |v, cx| v.revoke_result(lease_id, error, cx));
                }
                this.check_download_playback(cx);
            }
            Message::SkipMarkers {
                request,
                record,
                error,
            } => {
                if let Some((editor, _)) = &this.markers {
                    editor.update(cx, |view, cx| view.receive(request, record, error, cx));
                }
            }
            Message::FolderAdded => {
                this.folders.new_path = None;
            }
            Message::Folders { roots, status } => {
                if this.can_manage {
                    this.folders.roots = roots;
                    this.folders.status = status;
                }
            }
            Message::NativeEpisode { request, id } => {
                if this.playing.as_ref().is_some_and(|(r, _)| *r == request)
                    && this.screen == Screen::LocalPlayer
                    && !this.player.read(cx).has_device_source()
                {
                    this.playing = None;
                    this.handle_library_action(&LibraryAction::Play(id), cx);
                }
            }
            Message::MetadataResult { editor, error } => {
                if this.edit_generation == editor && this.screen == Screen::Metadata {
                    if let Some(error) = error {
                        if let Some(form) = &this.editor {
                            form.update(cx, |form, cx| form.save_failed(error, cx));
                        }
                    } else {
                        this.show(Screen::Library, cx);
                        this.send("library", json!({}), cx);
                    }
                }
            }
            Message::NativeSource { source } => {
                if this
                    .playing
                    .as_ref()
                    .is_some_and(|(req, id)| *req == source.request && *id == source.id)
                {
                    let request = source.request;
                    if this
                        .player
                        .update(cx, |p, cx| p.open_server(source, &this.server, cx))
                        .is_ok()
                    {
                        this.show(Screen::LocalPlayer, cx);
                    } else {
                        this.send(
                            "nativeStatus",
                            json!({"request":request,"kind":"fallback","position":0,"duration":0}),
                            cx,
                        );
                    }
                }
            }
            Message::NativeFallback { request } => {
                if this.playing.as_ref().is_some_and(|(r, _)| *r == request) {
                    let (_, id) = this.playing.take().unwrap();
                    this.show(Screen::Viewer, cx);
                    this.send("play", json!({"id":id}), cx);
                }
            }
            Message::NativeClosed { request } => {
                if this.playing.as_ref().is_some_and(|(r, _)| *r == request) {
                    this.playing = None;
                    if this.screen == Screen::LocalPlayer {
                        if this.player.read(cx).has_device_source() {
                            return;
                        }
                        this.show(Screen::Library, cx);
                        this.send("library", json!({}), cx);
                    }
                }
            }
            Message::Error { message } | Message::Notice { message } => {
                if this.screen == Screen::Library {
                    this.library
                        .update(cx, |lib, cx| lib.set_status(message, cx));
                } else {
                    this.notice = message;
                }
            }
        }
    }
}
