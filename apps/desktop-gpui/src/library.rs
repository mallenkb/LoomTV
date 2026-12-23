#[path = "library_detail.rs"]
mod detail;
#[path = "library_grid.rs"]
mod grid;
#[path = "library_health.rs"]
mod health;
#[path = "library_home.rs"]
mod home;
#[path = "library_lists.rs"]
mod lists;
use crate::appearance::rgb;
use grid::Filter;
use crate::{posters::Art, theme};
use gpui::{Animation, AnimationExt, Pixels, ScrollHandle};
use std::{
    cell::RefCell,
    collections::{BTreeMap, HashMap, HashSet},
    rc::Rc,
    sync::atomic::{AtomicBool, Ordering as AtomicOrdering},
    time::{Duration, Instant},
    ops::Range,
    sync::Arc,
};

use gpui::{
    Context, Div, ElementId, Entity, EventEmitter, FocusHandle, Focusable, FontWeight,
    KeyDownEvent, ObjectFit, PathBuilder, PathPromptOptions, RenderImage, ScrollStrategy,
    SharedString, Stateful, StyledImage, Subscription, UniformListScrollHandle, Window, canvas,
    div, img, linear_color_stop, linear_gradient, point, prelude::*, px, relative, uniform_list,
};

use crate::{
    catalog::{Section, Title},
    posters,
    text_field::TextField,
};

const BACKGROUND: u32 = 0x131313;
const SIDEBAR: u32 = 0x191919;
const PANEL: u32 = 0x202020;
const HOVER: u32 = 0x2a2a2a;
const BORDER: u32 = 0x333333;
const TEXT: u32 = 0xf5f2ee;
const MUTED: u32 = 0xb6afa6;
const ACCENT: u32 = 0xffac38;
const SELECTED: u32 = 0x382a18;

pub enum LibraryAction {
    AddFolder(&'static str),
    Play(String),
    Detail(String),
    Search,
    Profiles,
    Refresh,
    SetList {
        id: String,
        kind: &'static str,
        enabled: bool,
    },
    SetWatchlist {
        id: String,
        saved: bool,
    },
    SetWatched {
        ids: Vec<String>,
        reset_progress: Vec<(String, f64)>,
        enabled: bool,
    },
    EditMetadata(String),
    EditMarkers(String),
    LoadPoster {
        id: String,
        request: u64,
        backdrop: bool,
    },
    SavePoster {
        id: String,
        request: u64,
        image: String,
        backdrop: bool,
    },
    PosterStatus {
        id: String,
        pending: bool,
        message: Option<String>,
    },
    LiveTv,
    Downloads,
    Download {
        id: String,
        title: String,
    },
}

#[derive(Clone)]
struct SeriesSelection {
    id: String,
    season: Option<i32>,
    show_details: bool,
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum DetailMenu {
    Artwork,
    Title,
}

#[derive(Default)]
struct VisibleArt {
    keys: HashSet<(usize, Art)>,
    scheduled: bool,
}

struct PosterEntry {
    task: Option<gpui::Task<()>>,
    used: u64,
    ready: bool,
    retry_at: Option<Instant>,
    cancel: Arc<AtomicBool>,
    request: u64,
    image: Option<Arc<RenderImage>>,
}

#[derive(Default)]
enum Page {
    #[default]
    Catalog,
    Series(SeriesSelection),
    Detail {
        id: String,
        series: Option<SeriesSelection>,
    },
}

pub struct Library {
    profile: String,
    pub avatar: Option<gpui::ImageSource>,
    pub categories: Option<Vec<String>>,
    items: Vec<Title>,
    ids: HashMap<String, usize>,
    seasons: HashMap<String, BTreeMap<i32, Vec<usize>>>,
    searchable: Vec<String>,
    issues: HashMap<usize, String>,
    matches: Vec<usize>,
    section: Section,
    chosen_list_tab: Option<lists::Tab>,
    search_open: bool,
    library_filter: Filter,
    filter_open: bool,
    pub can_add_folders: bool,
    hero_index: usize,
    previous_hero: Option<usize>,
    hero_changed:Instant,
    captions: Vec<SharedString>,
    hover_motion: HashMap<usize,(bool,f32,Instant)>,
    hero_hover: bool,
    hero_focus: FocusHandle,
    hero_timer: Option<gpui::Task<()>>,
    pub(super) reduced_motion: bool,
    pub(super) featured_hero: bool,
    pub(super) provider_badges: bool,
    catalog_loaded: bool,
    watch: Vec<lists::WatchState>,
    resume_candidate: Option<(usize, usize, bool)>,
    pub(super) dismissed: HashMap<String, (f64, f64)>,
    pub(super) dismiss_subscription: Option<Subscription>,
    list_counts: (usize,usize),
    imdb_mark: Option<Arc<RenderImage>>,
    visible_art: Rc<RefCell<VisibleArt>>,
    stills: HashMap<String,PosterEntry>,
    landscapes: HashMap<String, PosterEntry>,
    logos: HashMap<String, PosterEntry>,
    art_frame: u64,
    rail_scrolls: [ScrollHandle; 6],
    rail_animation: Option<gpui::Task<()>>,
    rail_drag: Option<(usize,Pixels,Pixels,bool)>,
    home_scroll: ScrollHandle,
    home: Vec<home::Shelf>,
    order: home::Order,
    page: Page,
    detail_menu: Option<DetailMenu>,
    status: String,
    status_visible: bool,
    status_generation: u64,
    pub(super) markers_enabled: bool,
    can_edit_metadata: bool,
    can_edit_artwork: bool,
    downloads_enabled: bool,
    poster_scope: String,
    posters: HashMap<String, PosterEntry>,
    backdrops: HashMap<String, PosterEntry>,
    poster_request: u64,
    poster_uploads: HashMap<String, (u64, bool)>,
    query: String,
    search: Entity<TextField>,
    _search_observer: Subscription,
    focus: FocusHandle,
    results_focus: FocusHandle,
    catalog_scroll: UniformListScrollHandle,
    episode_scroll: UniformListScrollHandle,
    cursor: usize,
}

impl EventEmitter<LibraryAction> for Library {}

pub(super) enum ViewerEvent {
    DismissResume(String, f64, f64),
    Load { id:String, request:u64, kind:&'static str },
    Cancel(u64),
}
impl EventEmitter<ViewerEvent> for Library {}

impl Library {
    pub fn new(cx: &mut Context<Self>) -> Self {
        let search = cx.new(TextField::search);
        let search_observer = cx.observe(&search, |this, search, cx| {
            let query = search.read(cx).value().trim().to_lowercase();
            if query != this.query {
                this.query = query;
                this.page = Page::Catalog;
                this.filter(true);
                cx.notify();
            }
        });
        Self {
            profile: String::new(),
            avatar: None,
            categories: None,
            items: Vec::new(),
            ids: HashMap::new(),
            seasons: HashMap::new(),
            searchable: Vec::new(),
            issues: HashMap::new(),
            matches: Vec::new(),
            section: Section::Home,
            chosen_list_tab: None,
            search_open: false,
            library_filter: Filter::All,
            filter_open: false,
            can_add_folders: false,
            hero_index: 0,
            previous_hero: None, hero_changed:Instant::now(),captions:Vec::new(),hover_motion: HashMap::new(),
            hero_hover: false,
            hero_focus: cx.focus_handle(),
            hero_timer: None,
            reduced_motion: false,
            featured_hero: false,
            provider_badges: true,
            catalog_loaded: false,
            watch: Vec::new(),
            resume_candidate: None,
            dismissed: HashMap::new(), dismiss_subscription: None,
            list_counts: (0,0),
            imdb_mark: posters::imdb_mark(),
            visible_art: Default::default(),
            stills:HashMap::new(), landscapes: HashMap::new(), logos: HashMap::new(), art_frame: 0,
            rail_scrolls: Default::default(), rail_animation: None, rail_drag: None,
            home_scroll: ScrollHandle::new(),
            home: Vec::new(),
            order: home::Order::Library,
            page: Page::Catalog,
            detail_menu: None,
            status: String::new(),
            status_visible: false,
            status_generation: 0,
            can_edit_metadata: false,
            markers_enabled: false,
            can_edit_artwork: false,
            downloads_enabled: false,
            poster_scope: String::new(),
            posters: HashMap::new(),
            backdrops: HashMap::new(),
            poster_request: 0,
            poster_uploads: HashMap::new(),
            query: String::new(),
            search,
            _search_observer: search_observer,
            focus: cx.focus_handle(),
            results_focus: cx.focus_handle().tab_stop(true),
            catalog_scroll: UniformListScrollHandle::new(),
            episode_scroll: UniformListScrollHandle::new(),
            cursor: 0,
        }
    }

    pub fn focus(&self, window: &mut Window) {
        self.focus.focus(window);
    }

    pub fn download_catalog(&self) -> Vec<(String, String)> {
        self.items
            .iter()
            .filter(|item| item.kind != "series")
            .map(|item| (item.id.clone(), item.title.clone()))
            .collect()
    }

    pub fn set_downloads_enabled(&mut self, allowed: bool, cx: &mut Context<Self>) {
        self.downloads_enabled = allowed;
        cx.notify();
    }

    pub fn set_can_edit_metadata(&mut self, allowed: bool, cx: &mut Context<Self>) {
        self.can_edit_metadata = allowed;
        if !allowed && self.section == Section::Health {
            self.change_section(Section::All, cx);
        }
        cx.notify();
    }

    pub fn set_poster_scope(&mut self, scope: &str, cx: &mut Context<Self>) {
        if self.poster_scope == scope {
            return;
        }
        self.poster_scope = scope.to_owned();
        self.dismissed.clear();
        self.previous_hero = None;
        self.catalog_loaded = false;
        self.hero_timer = None;
        self.hero_hover = false;
        self.home_scroll = ScrollHandle::new();
        self.rail_scrolls = Default::default();
        self.chosen_list_tab = None;
        self.poster_uploads.clear();
        self.detail_menu = None;
        self.clear_posters(cx);
    }

    pub fn clear_posters(&mut self, cx: &mut Context<Self>) {
        self.visible_art = Default::default();
        for (_, entry) in self.posters.drain().chain(self.backdrops.drain()).chain(self.stills.drain()).chain(self.landscapes.drain()).chain(self.logos.drain()) {
            Self::release_art(entry, cx);
        }
        cx.notify();
    }

    pub fn set_can_edit_artwork(&mut self, allowed: bool, cx: &mut Context<Self>) {
        self.can_edit_artwork = allowed;
        if !allowed {
            for (id, _) in std::mem::take(&mut self.poster_uploads) {
                self.report_poster_status(id, false, None, cx);
            }
        }
        cx.notify();
    }

    pub fn can_choose_poster(&self, id: &str) -> bool {
        !self.poster_scope.is_empty()
            && self.can_edit_artwork
            && self.title(id).is_some_and(|item| item.can_edit_metadata)
    }

    pub fn poster_pending(&self, id: &str) -> bool {
        self.poster_uploads.contains_key(id)
    }

    fn load_poster(&mut self, id: String, cx: &mut Context<Self>) {
        self.load_artwork(id, false, cx);
    }

    fn load_backdrop(&mut self, id: String, cx: &mut Context<Self>) {
        self.load_artwork(id, true, cx);
    }

    fn backdrop(&self, id: &str) -> Option<Arc<RenderImage>> {
        self.backdrops.get(id).and_then(|entry| entry.image.clone())
    }

    fn load_artwork(&mut self, id: String, backdrop: bool, cx: &mut Context<Self>) {
        self.request_art(id, if backdrop { Art::Backdrop } else { Art::Poster }, cx);
    }

    fn cache(&self, art: Art) -> &HashMap<String, PosterEntry> {
        match art { Art::Poster => &self.posters, Art::Backdrop => &self.backdrops, Art::Still => &self.stills, Art::Landscape => &self.landscapes, Art::Logo => &self.logos }
    }

    fn cache_mut(&mut self, art: Art) -> &mut HashMap<String, PosterEntry> {
        match art { Art::Poster => &mut self.posters, Art::Backdrop => &mut self.backdrops, Art::Still => &mut self.stills, Art::Landscape => &mut self.landscapes, Art::Logo => &mut self.logos }
    }

    fn release_art(entry: PosterEntry, cx: &mut Context<Self>) {
        if !entry.ready {cx.emit(ViewerEvent::Cancel(entry.request));}
        entry.cancel.store(true, AtomicOrdering::Relaxed);
        if let Some(image) = entry.image { cx.drop_image(image, None); }
    }

    fn remove_artwork(&mut self, id: &str, backdrop: bool, cx: &mut Context<Self>) {
        for art in if backdrop { &[Art::Backdrop, Art::Landscape][..] } else { &[Art::Poster][..] } {
            if let Some(entry) = self.cache_mut(*art).remove(id) { Self::release_art(entry,cx); }
        }
    }

    // Prepaint has the intersection of both scroll masks. Collect interest once per
    // frame, after layout, so horizontally clipped cards never start downloads.
    fn art_interest(&self, index: Option<usize>, kinds: &'static [Art], cx: &Context<Self>) -> impl IntoElement + use<> {
        let visible = self.visible_art.clone();
        let view = cx.weak_entity();
        canvas(move |bounds, window, cx| {
            let mut batch = visible.borrow_mut();
            if let Some(i) = index {
                if !bounds.intersects(&window.content_mask().bounds) { return; }
                batch.keys.extend(kinds.iter().map(|art| (i,*art)));
            }
            if !batch.scheduled {
                batch.scheduled = true;
                let visible = visible.clone();
                let view = view.clone();
                cx.defer(move |cx| {
                    let mut batch = visible.borrow_mut();
                    batch.scheduled = false;
                    let _ = view.update(cx, |lib,cx| {
                        if Rc::ptr_eq(&visible,&lib.visible_art) { lib.sync_visible_art(&batch.keys,cx); }
                    });
                    batch.keys.clear();
                });
            }
        }, |_,_,_,_| {}).absolute().inset_0()
    }

    fn sync_visible_art(&mut self, keys: &HashSet<(usize,Art)>, cx: &mut Context<Self>) {
        self.art_frame = self.art_frame.wrapping_add(1);
        let frame = self.art_frame;
        for &(i,art) in keys {
            let Some(item) = self.items.get(i) else { continue };
            if art == Art::Logo && !item.desktop_artwork && item.logo_sources.is_empty() { continue; }
            let id = &item.id;
            if let Some(entry) = self.cache(art).get(id)
                && entry.retry_at.is_none_or(|after| after > Instant::now()) {
                let id = &self.items[i].id;
                let cache = match art {Art::Poster=> &mut self.posters,Art::Still=> &mut self.stills,Art::Landscape=> &mut self.landscapes,Art::Backdrop=> &mut self.backdrops,Art::Logo=> &mut self.logos};
                cache.get_mut(id).unwrap().used = frame;
            } else {
                self.request_art(id.clone(),art,cx);
            }
        }
        let pinned = match &self.page {
            Page::Detail{id,..} => Some(id.as_str()), Page::Series(series) => Some(series.id.as_str()), Page::Catalog => None,
        };
        for (cache,limit) in [(&mut self.posters,48),(&mut self.landscapes,12),(&mut self.stills,2),(&mut self.backdrops,3),(&mut self.logos,3)] {
            cache.retain(|id,entry| {
                if entry.used == frame || entry.ready || Some(id.as_str()) == pinned { true }
                else { cx.emit(ViewerEvent::Cancel(entry.request));entry.cancel.store(true,AtomicOrdering::Relaxed); false }
            });
            while cache.len() > limit {
                let Some(oldest) = cache.iter().filter(|(id,e)| e.used != frame && Some(id.as_str()) != pinned)
                    .min_by_key(|(_,e)| e.used).map(|(id,_)| id.clone()) else { break };
                if let Some(entry) = cache.remove(&oldest) { Self::release_art(entry,cx); }
            }
        }
    }

    fn request_art(&mut self,id:String, art: Art,cx:&mut Context<Self>) {
        if self.poster_scope.is_empty() { return; }
        let frame = self.art_frame;
        if let Some(entry) = self.cache_mut(art).get_mut(&id) {
            entry.used = frame;
            if entry.retry_at.is_none_or(|after| after > Instant::now()) { return; }
        }
        self.poster_request = self.poster_request.wrapping_add(1);
        let request = self.poster_request;
        self.cache_mut(art).insert(id.clone(), PosterEntry {task:None,request, used:frame, ready:false,retry_at:None,cancel:Default::default(),image:None});
        if matches!(art,Art::Logo|Art::Landscape|Art::Still) {
            let kind = match art {Art::Logo => "logo", Art::Still => "still", _ => "landscape"};
            cx.emit(ViewerEvent::Load {id,request,kind});
        } else {
            cx.emit(LibraryAction::LoadPoster {id,request,backdrop:art != Art::Poster});
        }
    }

    pub fn apply_server_poster(&mut self,id:String,request:u64,image:Option<String>,sources:Vec<String>,backdrop:bool,retry:bool,cx:&mut Context<Self>) {
        let art = [Art::Logo,Art::Landscape,Art::Still].into_iter().find(|art|self.cache(*art).get(&id).is_some_and(|e|e.request==request))
            .unwrap_or(if backdrop {Art::Backdrop} else {Art::Poster});
        self.decode_art(id,request,art,image,sources,retry,cx);
    }

    fn decode_art(&mut self,id:String,request:u64,art:Art,image:Option<String>,mut sources:Vec<String>,retry:bool,cx:&mut Context<Self>) {
        let Some(entry) = self.cache(art).get(&id).filter(|entry| entry.request == request) else {return};
        let cancel = entry.cancel.clone();
        if let Some(item) = self.title(&id) {
            let candidates = match art {Art::Logo => &item.logo_sources, Art::Poster => &item.poster_sources, _ => &item.backdrop_sources};
            for source in candidates { if !sources.contains(source) {sources.push(source.clone());} }
        }
        let transient = retry || !sources.is_empty();
        let scope = self.poster_scope.clone();
        let key = id.clone();
        let decode = cx.background_executor().spawn(async move {
            let _slot = posters::provider_download().await;
            if cancel.load(AtomicOrdering::Relaxed) {return None;}
            posters::display_artwork(image.as_deref(),&sources,art,&cancel).or_else(|| {
                if art == Art::Poster && !cancel.load(AtomicOrdering::Relaxed) { posters::read_local(&scope,&key).ok().flatten() } else {None}
            })
        });
        let cache_id = id.clone();
        let task = cx.spawn(async move |this,cx| {
            let image = decode.await;
            let _ = this.update(cx, |this,cx| {
                if let Some(entry) = this.cache_mut(art).get_mut(&id).filter(|e| e.request == request) {
                    entry.ready = true;
                    entry.retry_at = (image.is_none() && transient).then(|| Instant::now()+Duration::from_secs(30));
                    entry.image = image;
                    cx.notify();
                }
            });
        });
        if let Some(entry)=self.cache_mut(art).get_mut(&cache_id) {entry.task=Some(task);}
    }

    fn begin_artwork_upload(
        &mut self,
        id: &str,
        backdrop: bool,
        cx: &mut Context<Self>,
    ) -> Option<u64> {
        if self.poster_pending(id) || !self.can_choose_poster(id) {
            return None;
        }
        self.poster_request = self.poster_request.wrapping_add(1);
        let request = self.poster_request;
        self.poster_uploads
            .insert(id.to_owned(), (request, backdrop));
        self.report_poster_status(id.to_owned(), true, None, cx);
        Some(request)
    }

    pub fn choose_artwork(&mut self, id: String, backdrop: bool, cx: &mut Context<Self>) {
        let Some(request) = self.begin_artwork_upload(&id, backdrop, cx) else {
            return;
        };
        let picker = cx.prompt_for_paths(PathPromptOptions {
            files: true,
            directories: false,
            multiple: false,
            prompt: Some(
                if backdrop {
                    "Choose a JPEG or PNG cover image"
                } else {
                    "Choose a JPEG or PNG poster"
                }
                .into(),
            ),
        });
        cx.spawn(async move |this, cx| {
            let outcome = match picker.await {
                Ok(Ok(Some(paths))) => match paths.into_iter().next() {
                    Some(path) => Some(
                        cx.background_executor()
                            .spawn(async move { posters::prepare_upload(&path, backdrop) })
                            .await
                            .map_err(|error| format!("Could not prepare the image. {error}")),
                    ),
                    None => None,
                },
                Ok(Ok(None)) => None,
                _ => Some(Err("Could not open the file picker.".into())),
            };
            let _ = this.update(cx, |this, cx| {
                this.submit_artwork(id, request, backdrop, outcome, cx)
            });
        })
        .detach();
    }

    pub fn choose_provider_artwork(
        &mut self,
        id: String,
        source: String,
        backdrop: bool,
        cx: &mut Context<Self>,
    ) {
        let Some(request) = self.begin_artwork_upload(&id, backdrop, cx) else {
            return;
        };
        let prepare = cx.background_executor().spawn(async move {
            let _download = posters::provider_download().await;
            posters::prepare_provider_upload(&source, backdrop).map_err(|error| error.to_string())
        });
        cx.spawn(async move |this, cx| {
            let outcome = prepare.await;
            let _ = this.update(cx, |this, cx| {
                this.submit_artwork(id, request, backdrop, Some(outcome), cx)
            });
        })
        .detach();
    }

    fn submit_artwork(
        &mut self,
        id: String,
        request: u64,
        backdrop: bool,
        outcome: Option<Result<String, String>>,
        cx: &mut Context<Self>,
    ) {
        if !self.is_poster_upload(&id, request) {
            return;
        }
        match outcome {
            Some(Ok(image)) if self.can_choose_poster(&id) => {
                cx.emit(LibraryAction::SavePoster {
                    id,
                    request,
                    image,
                    backdrop,
                });
            }
            other => {
                self.poster_uploads.remove(&id);
                self.report_poster_status(id, false, other.and_then(Result::err), cx);
            }
        }
    }

    fn is_poster_upload(&self, id: &str, request: u64) -> bool {
        self.poster_uploads
            .get(id)
            .is_some_and(|(pending, _)| *pending == request)
    }

    pub fn finish_poster_upload(
        &mut self,
        id: String,
        request: u64,
        error: Option<String>,
        cx: &mut Context<Self>,
    ) {
        if !self.is_poster_upload(&id, request) {
            return;
        }
        let Some((_, backdrop)) = self.poster_uploads.remove(&id) else {
            return;
        };
        let label = if backdrop {
            "Background image"
        } else {
            "Poster"
        };
        let message = if let Some(error) = error {
            format!("Could not save the image. {error}")
        } else {
            if let Some(&index) = self.ids.get(&id) {
                self.items[index].has_artwork = Some(true);
            }
            self.remove_artwork(&id, backdrop, cx);
            self.load_artwork(id.clone(), backdrop, cx);
            format!("{label} saved to the library.")
        };
        self.report_poster_status(id, false, Some(message), cx);
    }

    fn report_poster_status(
        &mut self,
        id: String,
        pending: bool,
        message: Option<String>,
        cx: &mut Context<Self>,
    ) {
        if let Some(message) = &message {
            self.set_status(message.clone(), cx);
        }
        cx.emit(LibraryAction::PosterStatus {
            id,
            pending,
            message,
        });
        cx.notify();
    }

    fn poster(&self, item: &Title, width: f32, height: f32) -> Div {
        if let Some(image) = self
            .posters
            .get(&item.id)
            .and_then(|entry| entry.image.as_ref())
        {
            div()
                .w(px(width))
                .h(px(height))
                .flex_shrink_0()
                .overflow_hidden()
                .rounded_md()
                .child(
                    img(image.clone())
                        .size_full()
                        .object_fit(ObjectFit::Contain),
                )
        } else {
            tile(Icon::for_title(item), width)
        }
    }

    pub fn set_status(&mut self, status: String, cx: &mut Context<Self>) {
        self.status = status;
        // Like Electron's toasts: show the message, then hide it after 5s. The
        // status itself stays set so the catalog can still offer Retry.
        self.status_visible = !self.status.is_empty();
        self.status_generation += 1;
        let generation = self.status_generation;
        if self.status_visible {
            cx.spawn(async move |view, cx| {
                cx.background_executor().timer(crate::ui::TOAST_DURATION).await;
                let _ = view.update(cx, |lib, cx| {
                    if lib.status_generation == generation {
                        lib.status_visible = false;
                        cx.notify();
                    }
                });
            })
            .detach();
        }
        cx.notify();
    }

    pub fn replace(&mut self, profile: String, items: Vec<Title>, cx: &mut Context<Self>) {
        let profile_changed = self.profile != profile;
        if profile_changed {
            self.chosen_list_tab = None;
            self.page = Page::Catalog;
            self.section = Section::Home;
            self.order = home::Order::Library;
            self.library_filter = Filter::All;
            self.filter_open = false;
            self.search_open = false;
            self.hero_index = 0;
            self.query.clear();
            self.search
                .update(cx, |search, cx| search.set_value("", cx));
        }
        self.catalog_loaded = !profile.is_empty();
        self.visible_art = Default::default();
        self.previous_hero = None;
        for cache in [&mut self.posters,&mut self.backdrops,&mut self.landscapes,&mut self.stills,&mut self.logos] {
            cache.retain(|_,entry| !entry.ready || entry.image.is_some());
        }
        for (_,entry) in self.stills.drain() {Self::release_art(entry,cx);}
        self.profile = profile;
        self.items = items;
        self.ids = self
            .items
            .iter()
            .enumerate()
            .map(|(index, item)| (item.id.clone(), index))
            .collect();
        self.seasons.clear();
        let mut series_names = HashMap::new();
        for (index, item) in self.items.iter().enumerate() {
            if item.kind == "series" {
                series_names.insert(item.id.as_str(), item.title.as_str());
            }
            if item.kind == "episode"
                && let Some(id) = &item.series_id
            {
                self.seasons
                    .entry(id.clone())
                    .or_default()
                    .entry(item.season_number())
                    .or_default()
                    .push(index);
            }
        }
        for seasons in self.seasons.values_mut() {
            for episodes in seasons.values_mut() {
                episodes.sort_by_key(|index| self.items[*index].episode.unwrap_or(i32::MAX));
            }
        }
        self.searchable = self
            .items
            .iter()
            .map(|item| {
                let series_title = item
                    .series_id
                    .as_deref()
                    .and_then(|id| series_names.get(id).copied());
                format!(
                    "{} {} {}",
                    item.title,
                    item.metadata(series_title),
                    item.genres.join(" ")
                )
                .to_lowercase()
            })
            .collect();
        self.captions = self.items.iter().map(|item| {
            let local = self.seasons.get(&item.id).map_or(0,|s|s.keys().filter(|&&n|n>0).count());
            let seasons = if local == 0 {item.season_count.unwrap_or(0)} else {local};
            [item.year.filter(|v|*v>0).map(|y|y.to_string()), (seasons>0).then(||count_label(seasons,"Season"))]
                .into_iter().flatten().collect::<Vec<_>>().join(" · ").into()
        }).collect();
        self.hover_motion.clear();
        self.index_watch_state();
        self.issues = health::check(&self.items, &self.ids, &self.seasons);
        self.status.clear();
        self.filter(profile_changed);
        self.restore_page();
        self.build_home(cx);
        let current = match &self.page {
            Page::Series(series) => Some(series.id.clone()),
            Page::Detail { id, .. } => Some(id.clone()),
            Page::Catalog => None,
        };
        if let Some(id) = current {
            self.load_poster(id.clone(), cx);
            self.load_backdrop(id, cx);
        }
        cx.notify();
    }

    fn restore_page(&mut self) {
        match &mut self.page {
            Page::Series(series) if self.ids.contains_key(&series.id) => {
                if let Some(season) = series.season
                    && let Some(seasons) = self.seasons.get(&series.id)
                    && !seasons.contains_key(&season)
                {
                    series.season = seasons
                        .keys()
                        .find(|&&season| season != 0)
                        .or_else(|| seasons.keys().next())
                        .copied();
                }
            }
            Page::Detail { id, .. } if self.ids.contains_key(id) => {}
            _ => self.page = Page::Catalog,
        }
    }

    fn filter(&mut self, reset: bool) {
        let searching = !self.query.is_empty();
        if self.section == Section::List { self.list_counts = self.compute_list_counts(); }
        let list_tab = (self.section == Section::List).then(|| self.current_list_tab());
        let mut matches = self
            .items
            .iter()
            .enumerate()
            .filter(|(index, item)| {
                let grouped = self.grouped_episode(item);
                let included = match (self.section, list_tab) {
                    (Section::List, Some(lists::Tab::Saved)) => {
                        !grouped && (item.saved || item.favorite)
                    }
                    (Section::List, Some(lists::Tab::Watched)) => {
                        !grouped && self.watch_state(item).watched
                    }
                    (Section::Continue, _) => {
                        !grouped && self.watch_state(item).continue_at.is_some()
                    }
                    _ => self.section.includes(item, grouped, searching),
                };
                (self.section != Section::Health || self.issues.contains_key(index))
                    && included
                    && (list_tab == Some(lists::Tab::Watched) || self.matches_library_filter(item))
                    && self.matches_query(*index)
            })
            .map(|(index, _)| index)
            .collect::<Vec<_>>();
        if self.section == Section::Continue {
            matches.sort_by(|left, right| {
                self.watch_state(&self.items[*right])
                    .continue_at
                    .unwrap_or_default()
                    .total_cmp(
                        &self
                            .watch_state(&self.items[*left])
                            .continue_at
                            .unwrap_or_default(),
                    )
                    .then_with(|| self.searchable[*left].cmp(&self.searchable[*right]))
            });
        } else {
            matches.sort_by(|left, right| {
                self.display_order(*left,*right)
                    .then_with(|| self.searchable[*left].cmp(&self.searchable[*right]))
            });
        }
        self.matches = matches;
        if reset {
            self.cursor = 0;
            self.catalog_scroll
                .scroll_to_item_strict(0, ScrollStrategy::Top);
        }
    }

    pub fn title(&self, id: &str) -> Option<&Title> {
        self.ids.get(id).map(|index| &self.items[*index])
    }

    fn series_name(&self, item: &Title) -> Option<&str> {
        item.series_id
            .as_deref()
            .and_then(|id| self.title(id))
            .map(|series| series.title.as_str())
    }

    fn results(&self) -> &[usize] {
        match &self.page {
            Page::Series(series) if !series.show_details => series
                .season
                .and_then(|season| self.seasons.get(&series.id)?.get(&season))
                .map_or(&[], Vec::as_slice),
            Page::Catalog => &self.matches,
            Page::Series(_) | Page::Detail { .. } => &[],
        }
    }

    pub fn toggle_filter(&mut self, cx: &mut Context<Self>) {
        self.filter_open = !self.filter_open;
        cx.notify();
    }
    pub fn show_filters(&self) -> bool {
        matches!(self.page, Page::Catalog)
    }
    pub fn filter_menu(&self, cx: &mut Context<Self>) -> Div {
        div()
            .p_2().w(px(256.))
            .rounded_2xl()
            .bg(theme::surface())
            .border_1()
            .border_color(rgb(BORDER))
            .flex()
            .flex_col()
            .gap_1()
            .children(
                Filter::OPTIONS
                    .into_iter()
                    .enumerate()
                    .map(|(i, (filter, label))| {
                        button(("catalog-filter", i), filter == self.library_filter, false)
                            .justify_start()
                            .child(label)
                            .on_click(cx.listener(move |this, _, _, cx| {
                                this.library_filter = filter;
                                this.filter_open = false;
                                this.filter(true);
                                this.build_home(cx);
                                cx.notify();
                            }))
                    }),
            )
    }

    pub fn profile_name(&self) -> &str {
        &self.profile
    }

    pub fn section(&self) -> Section {
        self.section
    }

    pub fn open_search(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let section = if matches!(self.page, Page::Catalog) && matches!(self.section, Section::Movies|Section::Series|Section::Anime|Section::List) {self.section} else {Section::All};
        self.change_section(section,cx);
        self.search_open = true;
        self.search.read(cx).focus_handle(cx).focus(window);
        cx.notify();
    }

    pub fn change_section(&mut self, section: Section, cx: &mut Context<Self>) {
        self.hero_timer = None;
        self.rail_animation = None;
        self.hover_motion.clear();
        self.search_open = false;
        self.filter_open = false;
        self.library_filter = Filter::All;
        self.page = Page::Catalog;
        if self.section != section {
            self.chosen_list_tab = None;
        }
        self.section = section;
        self.detail_menu = None;
        self.query.clear();
        self.search
            .update(cx, |search, cx| search.set_value("", cx));
        self.filter(true);
        if section == Section::Home {
            self.build_home(cx);
        }
        cx.notify();
    }

    fn open_title(&mut self, id: String, window: &mut Window, cx: &mut Context<Self>) {
        self.hero_timer = None;
        self.detail_menu = None;
        self.load_poster(id.clone(), cx);
        self.load_backdrop(id.clone(), cx);
        let Some(item) = self.title(&id) else { return };
        self.page = if item.kind == "series" {
            let season = self.seasons.get(&id).and_then(|seasons| {
                seasons
                    .keys()
                    .find(|&&season| season != 0)
                    .or_else(|| seasons.keys().next())
                    .copied()
            });
            self.cursor = 0;
            self.episode_scroll
                .scroll_to_item_strict(0, ScrollStrategy::Top);
            Page::Series(SeriesSelection {
                id,
                season,
                show_details: false,
            })
        } else {
            let series = match &self.page {
                Page::Series(series) => Some(series.clone()),
                _ => None,
            };
            Page::Detail { id, series }
        };
        self.focus(window);
        cx.notify();
    }

    fn back(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        self.detail_menu = None;
        self.page = match &self.page {
            Page::Detail {
                series: Some(series),
                ..
            } => Page::Series(series.clone()),
            _ => Page::Catalog,
        };
        self.restore_page();
        self.results_focus.focus(window);
        cx.notify();
    }

    fn browse_keys(&mut self, event: &KeyDownEvent, window: &mut Window, cx: &mut Context<Self>) {
        let key = &event.keystroke;
        let search_focus = self.search.read(cx).focus_handle(cx);
        if key.modifiers.secondary() && key.key == "f" {
            self.open_search(window, cx);
            search_focus.focus(window);
            self.search.update(cx, |search, cx| search.select_all(cx));
        } else if key.key == "escape" && self.filter_open {
            self.filter_open = false;
        } else if key.key == "escape" && self.search_open {
            self.change_section(Section::Home, cx);
            self.focus(window);
        } else if key.key == "tab" {
            if key.modifiers.shift {
                window.focus_prev();
            } else {
                window.focus_next();
            }
        } else if key.key == "escape" && !matches!(self.page, Page::Catalog) {
            if self.detail_menu.is_some() {
                self.detail_menu = None;
                cx.notify();
            } else {
                self.back(window, cx);
            }
        } else if search_focus.is_focused(window)
            && !self.search.read(cx).is_composing()
            && matches!(key.key.as_str(), "enter" | "down")
        {
            self.cursor = 0;
            self.results_focus.focus(window);
            self.catalog_scroll.scroll_to_item(0, ScrollStrategy::Top);
        } else if self.results_focus.is_focused(window) {
            let results = self.results();
            if results.is_empty() {
                return;
            }
            let previous = self.cursor.min(results.len() - 1);
            let columns = if self.uses_grid() {
                self.grid_shape(window).0
            } else {
                1
            };
            self.cursor = match key.key.as_str() {
                "up" => previous.saturating_sub(columns),
                "left" if columns > 1 => previous.saturating_sub(1),
                "right" if columns > 1 => (previous + 1).min(results.len() - 1),
                "down" => (previous + columns).min(results.len() - 1),
                "home" => 0,
                "end" => results.len() - 1,
                "enter" => {
                    self.open_title(self.items[results[previous]].id.clone(), window, cx);
                    cx.stop_propagation();
                    return;
                }
                _ => return,
            };
            let scroll = if matches!(self.page, Page::Series(_)) {
                &self.episode_scroll
            } else {
                &self.catalog_scroll
            };
            scroll.scroll_to_item(self.cursor / columns, ScrollStrategy::Center);
        } else {
            return;
        }
        cx.stop_propagation();
        cx.notify();
    }

    fn heading(text: impl Into<SharedString>) -> Div {
        div()
            .text_size(px(30.))
            .line_height(px(38.))
            .font_weight(FontWeight::BOLD)
            .child(text.into())
    }

    fn catalog(&self, window: &mut Window, cx: &mut Context<Self>) -> Div {
        if !self.catalog_loaded {
            if !self.status.is_empty() {
                return div().p_6().child(button("retry-catalog",false,false).child("Retry").on_click(cx.listener(|_,_,_,cx|cx.emit(LibraryAction::Refresh))));
            }
            let inset = self.frame_inset(window);
            let (cols,width) = self.grid_shape(window);
            return div().flex_1().overflow_hidden()
                .when(self.section == Section::Home,|v|v.child(div().h((window.viewport_size().height*0.76).clamp(px(608.),px(691.2))).child(self.shimmer())))
                .child(div().mt_7().px(inset).flex().gap_6().children((0..cols).map(|_|div().w(px(width)).h(px(width*1.5)).rounded_xl().overflow_hidden().child(self.shimmer()))));
        }
        if self.section == Section::Home && self.query.is_empty() {
            return self.home_page(window, cx);
        }
        if self.section == Section::List {
            return self.my_list(window, cx);
        }
        let heading = if self.query.is_empty() {
            self.section.label()
        } else {
            "Search results"
        };
        div().flex_1().min_h_0().flex().flex_col().child(
            div().px(self.frame_inset(window)).pt_6().pb_6().flex().items_center().justify_between()
                .child(div().text_xl().font_weight(FontWeight::SEMIBOLD).child(heading))
                .when(self.section != Section::Continue, |row|row.child(self.order_button(cx)))
        )
            .child(self.results_view(window, cx))
    }

    fn results_view(&self, window: &mut Window, cx: &mut Context<Self>) -> Div {
        let length = self.results().len();
        if length == 0 {
            if let Some(page) = self.empty_category(cx) {
                return page;
            }
            let empty = match self.page {
                Page::Series(_) => "No episodes in this season.",
                _ if !self.query.is_empty() => "No titles match this search.",
                _ => self.section.empty_message(),
            };
            return div()
                .mx_6()
                .mt_2()
                .rounded(px(10.))
                .border_1()
                .border_color(rgb(BORDER))
                .bg(rgb(PANEL))
                .p_5()
                .text_color(rgb(MUTED))
                .child(empty)
                .when(!self.query.is_empty(), |this| {
                    this.child(
                        button("web-search", false, false)
                            .mt_3()
                            .child("Search in viewer")
                            .on_click(cx.listener(|_, _, _, cx| cx.emit(LibraryAction::Search))),
                    )
                });
        }
        if self.uses_grid() {
            return self.poster_grid(window, cx);
        }
        let (list_id, scroll) = if matches!(self.page, Page::Series(_)) {
            ("episodes", &self.episode_scroll)
        } else {
            ("titles", &self.catalog_scroll)
        };
        let focused = self.results_focus.is_focused(window);
        div()
            .track_focus(&self.results_focus)
            .flex_1()
            .min_h(px(0.))
            .overflow_hidden()
            .child(
                uniform_list(
                    list_id,
                    length,
                    cx.processor(move |this, range: Range<usize>, _, cx| {
                        range.map(|row| this.row(row, focused, cx)).collect()
                    }),
                )
                .size_full()
                .track_scroll(scroll.clone()),
            )
    }

    fn row(&self, row: usize, focused: bool, cx: &mut Context<Self>) -> Div {
        let item = &self.items[self.results()[row]];
        let id = item.id.clone();
        let selected = focused && row == self.cursor.min(self.results().len() - 1);
        let meta = if self.section == Section::Health {
            self.issues
                .get(&self.results()[row])
                .cloned()
                .unwrap_or_default()
        } else {
            item.metadata(self.series_name(item))
        };
        let series = item.kind == "series";
        let progress = item.progress();
        let primary = if series {
            "Episodes"
        } else {
            item.play_label()
        };
        div().h(px(70.)).px_6().pb_1().child(
            div()
                .flex()
                .items_center()
                .gap_2()
                .h_full()
                .px_2()
                .rounded(px(8.))
                .border_1()
                .border_color(rgb(if selected { ACCENT } else { BORDER }))
                .bg(rgb(if selected { SELECTED } else { PANEL }))
                .child(
                    div()
                        .id(("title", row))
                        .tab_index(0)
                        .flex_1()
                        .min_w(px(0.))
                        .h_full()
                        .flex()
                        .items_center()
                        .gap_3()
                        .rounded(px(6.))
                        .cursor_pointer()
                        .hover(|style| style.bg(rgb(HOVER)))
                        .focus(|style| style.bg(rgb(SELECTED)))
                        .on_click(cx.listener(move |this, _, window, cx| {
                            this.cursor = row;
                            this.open_title(id.clone(), window, cx);
                        }))
                        .child(self.poster(item, 40., 54.))
                        .child(
                            div()
                                .flex_1()
                                .min_w(px(0.))
                                .child(
                                    div()
                                        .text_size(px(14.))
                                        .font_weight(FontWeight::SEMIBOLD)
                                        .truncate()
                                        .child(item.title.clone()),
                                )
                                .child(
                                    div()
                                        .text_color(rgb(MUTED))
                                        .text_size(px(12.))
                                        .truncate()
                                        .child(meta),
                                ),
                        ),
                )
                .when(item.saved, |this| {
                    this.child(glyph(Icon::Bookmark, ACCENT, 15.))
                })
                .when(progress > 0.0, |this| {
                    this.child(div().w(px(42.)).child(progress_bar(progress)))
                })
                .when(item.available || series, |this| {
                    let play_id = item.id.clone();
                    this.child(
                        button(("title-action", row), false, false)
                            .min_w(px(82.))
                            .child(primary)
                            .on_click(cx.listener(move |this, _, window, cx| {
                                this.cursor = row;
                                if series {
                                    this.open_title(play_id.clone(), window, cx);
                                } else {
                                    cx.emit(LibraryAction::Play(play_id.clone()));
                                }
                            })),
                    )
                }),
        )
    }
}

impl Render for Library {
    fn render(&mut self, window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let page = match &self.page {
            Page::Series(series) => self
                .title(&series.id)
                .map(|item| self.series(item, series, window, cx).into_any_element()),
            Page::Detail { id, .. } => self
                .title(id)
                .map(|item| self.detail(item, window, cx).into_any_element()),
            Page::Catalog => None,
        }
        .unwrap_or_else(|| self.catalog(window, cx).into_any_element());
        div()
            .id("native-library")
            .relative()
            .track_focus(&self.focus)
            .tab_group()
            .on_key_down(cx.listener(Self::browse_keys))
            .size_full()
            .when(self.status_visible && !self.status.is_empty(), |root| {
                let error = !self.status.ends_with('…');
                root.child(gpui::deferred(crate::ui::toast(
                    ("library-toast", self.status_generation),
                    self.status.clone().into(),
                    error,
                )))
            })
            .flex()
            .overflow_hidden()
            .bg(rgb(BACKGROUND))
            .text_color(rgb(TEXT))
            .text_size(px(14.))
            .child(
                div()
                    .flex_1()
                    .min_w(px(0.))
                    .min_h(px(0.))
                    .flex()
                    .flex_col()
                    .when(
                        matches!(self.page, Page::Catalog)
                            && (self.section != Section::Home || self.search_open)
                            && !crate::appearance::classic(),
                        |panel| panel.pt(px(88.)),
                    )
                    .when(self.search_open, |panel| {
                        panel.child(div().px_6().py_3().child(self.search.clone()))
                    })
                    .child(page),
            )
            .child(self.art_interest(None, &[],cx))
            .when(matches!(self.page, Page::Catalog), |panel| panel.children(self.resume_bar(window,cx)))
            .when(self.show_filters(), |panel| {
                panel.child(
                    div()
                        .absolute()
                        .top(px(24.))
                        .right(self.frame_inset(window))
                        .flex()
                        .flex_col()
                        .items_end()
                        .gap_2()
                        .child(
                            div()
                                .id("library-filter-toggle")
                                .tab_index(0)
                                .size(px(48.))
                                .rounded_full()
                                .flex()
                                .items_center()
                                .justify_center()
                                .cursor_pointer()
                                .bg(rgb(PANEL))
                                .border_1()
                                .border_color(rgb(BORDER))
                                .tooltip(crate::shell::hint("Filter library"))
                                .child(crate::shell::icon(
                                    "filter",
                                    18.,
                                    if self.library_filter == Filter::All {
                                        MUTED
                                    } else {
                                        ACCENT
                                    },
                                ))
                                .hover(|s|s.bg(theme::surface_3())).active(|s|s.bg(theme::active_bg())).focus(|s|s.border_2().border_color(theme::accent()))
                                .on_click(cx.listener(|this, _, _, cx| this.toggle_filter(cx))),
                        )
                        .when(self.filter_open, |v| v.child(self.filter_menu(cx))).id("filter-controls").on_mouse_down_out(cx.listener(|lib,_,_,cx|{if lib.filter_open {lib.filter_open=false;cx.notify();}})),
                )
            })
    }
}

fn count_label(count: usize, name: &str) -> String {
    let suffix = if count == 1 { "" } else { "s" };
    format!("{count} {name}{suffix}")
}

fn button(id: impl Into<ElementId>, selected: bool, primary: bool) -> Stateful<Div> {
    let (background, color, border) = if primary {
        (ACCENT, BACKGROUND, ACCENT)
    } else if selected {
        (SELECTED, ACCENT, SELECTED)
    } else {
        (SIDEBAR, TEXT, BORDER)
    };
    div()
        .id(id)
        .tab_index(0)
        .h(px(36.))
        .px_2()
        .flex()
        .items_center()
        .justify_center()
        .gap_2()
        .rounded(px(7.))
        .cursor_pointer()
        .text_size(px(13.))
        .font_weight(FontWeight::MEDIUM)
        .border_1()
        .border_color(rgb(border))
        .bg(rgb(background))
        .text_color(rgb(color))
        .hover(move |style| {
            style.bg(rgb(if primary {
                0xffbd5f
            } else if selected {
                0x48351f
            } else {
                HOVER
            }))
        })
        .focus(|style| style.border_color(rgb(0x8fd0ff)))
}

fn progress_bar(fraction: f32) -> Div {
    div()
        .h(px(3.))
        .w_full()
        .rounded_full()
        .overflow_hidden()
        .bg(rgb(BORDER))
        .child(div().h_full().w(relative(fraction)).bg(rgb(ACCENT)))
}

fn tile(icon: Icon, extent: f32) -> Div {
    let (background, accent) = match icon {
        Icon::Film => (0x392b1b, 0xf2bc75),
        Icon::Series => (0x2b293b, 0xc8b8fc),
        Icon::Anime => (0x3b2931, 0xf5b0cc),
        _ => (0x233333, 0x99cfcb),
    };
    div()
        .size(px(extent))
        .flex_shrink_0()
        .rounded(px(7.))
        .bg(rgb(background))
        .flex()
        .items_center()
        .justify_center()
        .child(glyph(icon, accent, extent * 0.46))
}

#[derive(Clone, Copy)]
enum Icon {
    Film,
    Series,
    Anime,
    Other,
    Bookmark,
    Refresh,
    Back,
    ChevronLeft,
    ChevronRight,
    ChevronDown,
}

impl Icon {
    fn for_title(title: &Title) -> Self {
        match title.kind.as_str() {
            _ if title.anime => Self::Anime,
            "movie" => Self::Film,
            "episode" | "series" => Self::Series,
            _ => Self::Other,
        }
    }

    fn lines(self) -> &'static [&'static [(f32, f32)]] {
        match self {
            Self::Film => &[
                &[(2., 4.), (14., 4.), (14., 13.), (2., 13.), (2., 4.)],
                &[(2., 7.), (14., 7.)],
                &[(5., 4.), (3., 7.)],
                &[(9., 4.), (7., 7.)],
                &[(13., 4.), (11., 7.)],
            ],
            Self::Series => &[
                &[(2., 3.), (14., 3.), (14., 11.), (2., 11.), (2., 3.)],
                &[(5., 14.), (11., 14.)],
            ],
            Self::Anime => &[&[
                (8., 1.8),
                (9.6, 6.4),
                (14.2, 8.),
                (9.6, 9.6),
                (8., 14.2),
                (6.4, 9.6),
                (1.8, 8.),
                (6.4, 6.4),
                (8., 1.8),
            ]],
            Self::Other => &[&[
                (2., 4.),
                (7., 4.),
                (9., 6.),
                (14., 6.),
                (14., 13.),
                (2., 13.),
                (2., 4.),
            ]],
            Self::Bookmark => &[&[
                (4., 2.),
                (12., 2.),
                (12., 14.),
                (8., 11.),
                (4., 14.),
                (4., 2.),
            ]],
            Self::Refresh => &[
                &[(13., 6.), (11., 3.), (7., 2.5), (4., 4.), (2.5, 7.)],
                &[(13., 2.5), (13., 6.), (9.5, 6.)],
                &[(3., 10.), (5., 13.), (9., 13.5), (12., 12.), (13.5, 9.)],
                &[(3., 13.5), (3., 10.), (6.5, 10.)],
            ],
            Self::Back => &[&[(8., 3.), (3., 8.), (8., 13.)], &[(3., 8.), (14., 8.)]],
            Self::ChevronLeft => &[&[(10.,3.),(5.,8.),(10.,13.)]],
            Self::ChevronRight => &[&[(6., 3.), (11., 8.), (6., 13.)]],
            Self::ChevronDown => &[&[(3., 6.), (8., 11.), (13., 6.)]],
        }
    }
}

fn glyph(icon: Icon, color: u32, extent: f32) -> impl IntoElement {
    canvas(
        |_, _, _| (),
        move |bounds, _, window, _| {
            let offset = |(x, y): (f32, f32)| {
                bounds.origin + point(px(x * extent / 16.), px(y * extent / 16.))
            };
            let mut path = PathBuilder::stroke(px(extent * 0.085));
            for line in icon.lines() {
                path.move_to(offset(line[0]));
                for point in &line[1..] {
                    path.line_to(offset(*point));
                }
            }
            if let Ok(path) = path.build() {
                window.paint_path(path, rgb(color));
            }
        },
    )
    .size(px(extent))
    .flex_shrink_0()
}
