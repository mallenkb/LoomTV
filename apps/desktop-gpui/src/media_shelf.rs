use crate::ui::ScrollAxisExt as _;
use crate::theme;
use gpui::Focusable;
use std::{
    collections::{BTreeMap, HashMap, HashSet, VecDeque},
    path::{Path, PathBuf},
    sync::{
        Arc,
        atomic::{AtomicBool, Ordering},
    },
};

use anyhow::{Context as _, Result, ensure};
use gpui::{
    Context, Div, Entity, EventEmitter, FocusHandle, KeyDownEvent, ObjectFit, PathPromptOptions,
    Render, RenderImage, ScrollHandle, SharedString, Stateful, StyledImage, Subscription, Window,
    div, img, prelude::*, px, svg,
};

use crate::text_field::TextField;
#[path = "shelf_content.rs"]
pub(crate) mod content;
use content::{ChapterBlock, Item, Kind, Part, Preferences};

const PAGE_SIZE: usize = 80;

pub(crate) enum ShelfAction {
    Play(PathBuf),
}

#[derive(Clone, Default)]
pub(crate) struct ShelfAudioProgress {
    owner: String,
    file: PathBuf,
    seconds: u64,
    finished: bool,
}
impl gpui::Global for ShelfAudioProgress {}
impl ShelfAudioProgress {
    pub(crate) fn report(file: &Path, seconds: u64, finished: bool, cx: &mut gpui::App) {
        let Some(current) = cx.try_global::<Self>() else {
            return;
        };
        if current.file != file
            || (current.finished == finished && current.seconds.abs_diff(seconds) < 5)
        {
            return;
        }
        let mut update = current.clone();
        update.seconds = seconds;
        update.finished = finished;
        cx.set_global(update);
    }
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum ShelfView {
    Library,
    Progress,
    Creators,
    Collections,
    Tracks,
    Folders,
}
impl ShelfView {
    fn options(kind: Kind) -> &'static [(Self, &'static str)] {
        match kind {
            Kind::Music => &[
                (Self::Library, "Albums"),
                (Self::Creators, "Artists"),
                (Self::Tracks, "Tracks"),
                (Self::Folders, "Folders"),
            ],
            Kind::Comics => &[
                (Self::Library, "Series"),
                (Self::Progress, "In progress"),
                (Self::Collections, "Volumes"),
                (Self::Folders, "Folders"),
            ],
            Kind::Books | Kind::Audiobooks => &[
                (Self::Library, "Library"),
                (Self::Progress, "In progress"),
                (Self::Creators, "Authors"),
                (Self::Folders, "Folders"),
            ],
            Kind::Photos => &[],
        }
    }
    fn group(self, kind: Kind, item: &Item) -> &str {
        match self {
            Self::Folders => Path::new(&item.relative_path)
                .parent()
                .and_then(Path::to_str)
                .filter(|v| !v.is_empty())
                .unwrap_or("Root folder"),
            Self::Creators => {
                if item.creator().is_empty() {
                    "Unknown creator"
                } else {
                    item.creator()
                }
            }
            Self::Tracks | Self::Collections => {
                if item.collection().is_empty() {
                    "Unsorted"
                } else {
                    item.collection()
                }
            }
            _ if kind == Kind::Music || kind == Kind::Comics => item.collection(),
            _ => {
                if item.creator().is_empty() {
                    "Unknown author"
                } else {
                    item.creator()
                }
            }
        }
    }
}

struct Reader {
    item: Item,
    index: usize,
    count: usize,
    photos: Vec<usize>,
    part: Option<Part>,
    loading: bool,
}

pub(crate) struct MediaShelf {
    key: String,
    kind: Kind,
    preferences: Preferences,
    search: Entity<TextField>,
    _search_subscription: Subscription,
    items: Arc<[Item]>,
    view: ShelfView,
    groups: BTreeMap<String, Vec<usize>>,
    root_counts: HashMap<PathBuf, usize>,
    queue: VecDeque<Item>,
    playing: Option<PathBuf>,
    matches: Vec<usize>,
    visible: Vec<usize>,
    root: Option<PathBuf>,
    folder: PathBuf,
    all: bool,
    query: String,
    show_search: bool,
    confirming: Option<PathBuf>,
    thumbs: HashMap<usize, Arc<RenderImage>>,
    thumb_task: Option<gpui::Task<()>>,
    scan_cancel: Arc<AtomicBool>,
    scroll: ScrollHandle,
    focus: FocusHandle,
    reader_focus: FocusHandle,
    focus_reader: bool,
    page: usize,
    reader: Option<Reader>,
    generation: u64,
    scanning: bool,
    notice: Option<String>,
}

impl EventEmitter<ShelfAction> for MediaShelf {}

impl MediaShelf {
    pub(crate) fn new(scope: String, cx: &mut Context<Self>) -> Self {
        let search = cx.new(|cx| TextField::new("", "Search titles", cx));
        let subscription = cx.observe(&search, |this, field, cx| {
            let query = field.read(cx).value().trim().to_lowercase();
            if query != this.query {
                this.query = query;
                if this.kind == Kind::Photos {
                    this.update_page(cx);
                } else {
                    this.filter(cx);
                }
            }
        });
        cx.observe_global::<ShelfAudioProgress>(|this, cx| {
            let Some(update) = cx.try_global::<ShelfAudioProgress>().cloned() else {
                return;
            };
            if update.owner != this.key || this.playing.as_ref() != Some(&update.file) {
                return;
            }
            if this
                .preferences
                .audio
                .get(&update.file)
                .copied()
                .unwrap_or(0)
                != update.seconds
                || this.preferences.finished.contains(&update.file) != update.finished
            {
                match content::write_preferences(&this.key, |prefs| {
                    prefs.audio.insert(update.file.clone(), update.seconds);
                    if update.finished {
                        prefs.finished.insert(update.file.clone());
                    } else {
                        prefs.finished.remove(&update.file);
                    }
                    Ok(())
                }) {
                    Ok(prefs) => this.preferences = prefs,
                    Err(error) => this.show_error(error, cx),
                }
            }
            if update.finished {
                this.playing = None;
                this.play_next(cx);
            }
            cx.notify();
        })
        .detach();
        cx.on_release(|shelf, cx| {
            shelf.scan_cancel.store(true, Ordering::Relaxed);
            for (_, image) in shelf.thumbs.drain() {
                cx.drop_image(image, None);
            }
            shelf.release_part(cx);
        })
        .detach();
        Self {
            key: content::preference_key(&scope),
            kind: Kind::Photos,
            preferences: Preferences::default(),
            search,
            _search_subscription: subscription,
            items: Arc::default(),
            view: ShelfView::Library,
            groups: BTreeMap::new(),
            root_counts: HashMap::new(),
            queue: VecDeque::new(),
            playing: None,
            matches: Vec::new(),
            visible: Vec::new(),
            root: None,
            folder: PathBuf::new(),
            all: false,
            query: String::new(),
            show_search: false,
            confirming: None,
            thumbs: HashMap::new(),
            thumb_task: None,
            scan_cancel: Arc::default(),
            scroll: ScrollHandle::new(),
            focus: cx.focus_handle(),
            reader_focus: cx.focus_handle(),
            focus_reader: false,
            page: 0,
            reader: None,
            generation: 0,
            scanning: false,
            notice: None,
        }
    }

    pub(crate) fn activate(&mut self, cx: &mut Context<Self>) {
        match content::read_preferences(&self.key) {
            Ok(preferences) => {
                self.preferences = preferences;
                self.scan(cx);
            }
            Err(error) => self.show_error(error, cx),
        }
    }

    pub(crate) fn deactivate(&mut self, cx: &mut Context<Self>) {
        self.generation += 1;
        self.scan_cancel.store(true, Ordering::Relaxed);
        self.clear_thumbs(cx);
        self.release_part(cx);
        self.reader = None;
        self.confirming = None;
        self.scanning = false;
        cx.notify();
    }

    fn show_error(&mut self, error: anyhow::Error, cx: &mut Context<Self>) {
        self.notice = Some(format!("{error:#}"));
        cx.notify();
    }

    fn roots(&self) -> &[PathBuf] {
        self.preferences
            .roots
            .get(&self.kind)
            .map(Vec::as_slice)
            .unwrap_or_default()
    }

    fn select(&mut self, kind: Kind, cx: &mut Context<Self>) {
        if self.kind == kind {
            return;
        }
        self.root = None;
        self.folder.clear();
        self.all = false;
        self.query.clear();
        self.view = ShelfView::Library;
        self.root_counts.clear();
        self.kind = kind;
        self.items = Arc::default();
        self.matches.clear();
        self.search
            .update(cx, |search, cx| search.set_value("", cx));
        self.scan(cx);
    }

    fn filter(&mut self, cx: &mut Context<Self>) {
        let mut seen = HashSet::new();
        let parent = self.root.as_ref().map(|root| root.join(&self.folder));
        self.matches = self
            .items
            .iter()
            .enumerate()
            .filter_map(|(index, item)| {
                let include = if self.kind == Kind::Photos && !self.all {
                    Some(item.root.as_ref()) == self.root.as_deref()
                        && item.path.parent() == parent.as_deref()
                } else {
                    !item.folder()
                        && (self.all || self.root.as_deref() == Some(item.root.as_ref()))
                        && (self.kind == Kind::Photos || item.search.contains(&self.query))
                        && (self.view != ShelfView::Progress
                            || !self.preferences.finished.contains(&item.path)
                                && (self
                                    .preferences
                                    .position
                                    .get(&item.path)
                                    .is_some_and(|p| *p > 0)
                                    || self
                                        .preferences
                                        .audio
                                        .get(&item.path)
                                        .is_some_and(|p| *p > 0)))
                        && seen.insert(&item.path)
                };
                include.then_some(index)
            })
            .collect();
        if self.kind == Kind::Photos && self.all {
            self.matches
                .sort_by_key(|&i| std::cmp::Reverse(self.items[i].modified));
        }
        self.page = 0;
        self.update_page(cx);
    }

    fn clear_thumbs(&mut self, cx: &mut gpui::App) {
        self.thumb_task = None;
        for (_, image) in self.thumbs.drain() {
            cx.drop_image(image, None);
        }
    }

    fn update_page(&mut self, cx: &mut Context<Self>) {
        self.scroll.set_offset(gpui::point(px(0.), px(0.)));
        self.visible = self
            .matches
            .iter()
            .skip(self.page * PAGE_SIZE)
            .take(PAGE_SIZE)
            .copied()
            .filter(|&i| {
                self.kind != Kind::Photos
                    || self.query.is_empty()
                    || self.items[i].title.to_lowercase().contains(&self.query)
            })
            .collect();
        self.groups.clear();
        if self.kind != Kind::Photos {
            for &index in &self.visible {
                let name = self.view.group(self.kind, &self.items[index]);
                self.groups.entry(name.to_owned()).or_default().push(index);
            }
        }
        self.thumb_task = None;
        self.thumbs.retain(|index, image| {
            if self.visible.contains(index) {
                true
            } else {
                cx.drop_image(image.clone(), None);
                false
            }
        });
        if self.kind == Kind::Photos {
            let pending: Vec<_> = self
                .visible
                .iter()
                .copied()
                .filter(|i| !self.thumbs.contains_key(i))
                .filter(|&i| !self.items[i].folder() || self.items[i].preview.is_some())
                .map(|i| (i, self.items[i].clone()))
                .collect();
            if !pending.is_empty() {
                self.thumb_task = Some(cx.spawn(async move |this, cx| {
                    for (index, item) in pending {
                        let result = cx
                            .background_executor()
                            .spawn(async move { content::thumbnail(&item) })
                            .await;
                        if let Ok(image) = result
                            && this
                                .update(cx, |shelf, cx| {
                                    shelf.thumbs.insert(index, image);
                                    cx.notify();
                                })
                                .is_err()
                        {
                            break;
                        }
                    }
                }));
            }
        }
        cx.notify();
    }

    fn location(&mut self, root: Option<PathBuf>, folder: PathBuf, cx: &mut Context<Self>) {
        self.all = root.is_none();
        self.root = root;
        self.folder = folder;
        self.query.clear();
        self.search.update(cx, |s, cx| s.set_value("", cx));
        self.confirming = None;
        self.filter(cx);
    }

    fn release_part(&mut self, cx: &mut gpui::App) {
        match self.reader.as_mut().and_then(|r| r.part.take()) {
            Some(Part::Image(image)) => cx.drop_image(image, None),
            Some(Part::Chapter(blocks)) => {
                for block in blocks {
                    if let ChapterBlock::Illustration(image, _) = block {
                        cx.drop_image(image, None);
                    }
                }
            }
            None => {}
        }
    }

    fn scan(&mut self, cx: &mut Context<Self>) {
        self.generation += 1;
        self.scan_cancel.store(true, Ordering::Relaxed);
        self.scan_cancel = Arc::default();
        let cancelled = self.scan_cancel.clone();
        self.clear_thumbs(cx);
        self.release_part(cx);
        self.reader = None;
        self.confirming = None;
        self.notice = None;
        if !self.all
            && self
                .root
                .as_ref()
                .is_none_or(|root| !self.roots().contains(root))
        {
            self.root = self.roots().first().cloned();
            self.folder.clear();
        }
        let generation = self.generation;
        let roots = self.roots().to_vec();
        let kind = self.kind;
        self.scanning = !roots.is_empty();
        if roots.is_empty() {
            self.items = Arc::default();
            self.filter(cx);
            return;
        }
        let previous = self.items.clone();
        let task = cx
            .background_executor()
            .spawn(async move { content::scan(roots, kind, &cancelled, &previous) });
        cx.spawn(async move |this, cx| {
            let (items, problems) = task.await;
            let _ = this.update(cx, |this, cx| {
                if this.generation != generation {
                    return;
                }
                this.clear_thumbs(cx);
                this.root_counts.clear();
                for item in &items {
                    if !item.folder() {
                        *this.root_counts.entry(item.root.to_path_buf()).or_default() += 1;
                    }
                }
                this.items = items.into();
                this.scanning = false;
                this.notice = problems.into_iter().next().map(|(_, error)| error);
                this.filter(cx);
            });
        })
        .detach();
        cx.notify();
    }

    fn add_folder(&mut self, cx: &mut Context<Self>) {
        let picker = cx.prompt_for_paths(PathPromptOptions {
            files: false,
            directories: true,
            multiple: false,
            prompt: Some("Add media folder".into()),
        });
        let generation = self.generation;
        let kind = self.kind;
        cx.spawn(async move |this, cx| {
            let Ok(selection) = picker.await else {
                return;
            };
            let _ = this.update(cx, |this, cx| {
                if this.generation != generation {
                    return;
                }
                let result = (|| -> Result<Option<Preferences>> {
                    let Some(folder) = selection?.and_then(|paths| paths.into_iter().next()) else {
                        return Ok(None);
                    };
                    let folder = folder
                        .canonicalize()
                        .context("The selected folder is unavailable.")?;
                    ensure!(folder.is_dir(), "Choose a media folder.");
                    let selected = folder.clone();
                    content::write_preferences(&this.key, |preferences| {
                        let roots = preferences.roots.entry(kind).or_default();
                        if !roots.contains(&folder) {
                            ensure!(
                                roots.len() < 128,
                                "This shelf has reached its folder limit."
                            );
                            roots.push(folder);
                        }
                        Ok(())
                    })
                    .map(|prefs| {
                        this.root = Some(selected);
                        this.all = false;
                        this.folder.clear();
                        Some(prefs)
                    })
                })();
                match result {
                    Ok(Some(preferences)) => {
                        this.preferences = preferences;
                        this.scan(cx);
                    }
                    Ok(None) => {}
                    Err(error) => this.show_error(error, cx),
                }
            });
        })
        .detach();
    }

    fn remove_folder(&mut self, path: &PathBuf, cx: &mut Context<Self>) {
        match content::write_preferences(&self.key, |preferences| {
            preferences
                .roots
                .entry(self.kind)
                .or_default()
                .retain(|root| root != path);
            Ok(())
        }) {
            Ok(preferences) => {
                self.preferences = preferences;
                self.scan(cx);
            }
            Err(error) => self.show_error(error, cx),
        }
    }

    fn open(&mut self, index: usize, cx: &mut Context<Self>) {
        let Some(item) = self.items.get(index).cloned() else {
            return;
        };
        if item.folder() {
            self.location(
                Some(item.root.to_path_buf()),
                PathBuf::from(item.relative_path),
                cx,
            );
            return;
        }
        self.notice = None;
        if self.kind.audio() {
            self.queue.clear();
            self.start_audio(&item, cx);
            return;
        }
        let photo = self.kind == Kind::Photos;
        let photos: Vec<_> = self
            .visible
            .iter()
            .copied()
            .filter(|&i| photo && !self.items[i].folder())
            .collect();
        let count = photos.len();
        let position = if photo {
            let Some(position) = photos.iter().position(|&i| i == index) else {
                return;
            };
            position
        } else {
            self.preferences
                .position
                .get(&item.path)
                .copied()
                .unwrap_or(0)
        };
        self.focus_reader = true;
        self.reader = Some(Reader {
            photos,
            item,
            index: position,
            count,
            part: None,
            loading: false,
        });
        self.read_part(position, cx);
    }

    fn start_audio(&mut self, item: &Item, cx: &mut Context<Self>) {
        if !self
            .preferences
            .roots
            .values()
            .flatten()
            .any(|path| path == item.root.as_ref())
        {
            return;
        }
        match item.checked_path() {
            Ok(path) => {
                let seconds = self
                    .preferences
                    .audio
                    .get(path)
                    .copied()
                    .unwrap_or_default();
                self.playing = Some(path.to_path_buf());
                cx.set_global(ShelfAudioProgress {
                    owner: self.key.clone(),
                    file: path.to_path_buf(),
                    seconds,
                    finished: self.preferences.finished.contains(path),
                });
                ShelfAudioProgress::report(path, seconds, false, cx);
                cx.emit(ShelfAction::Play(path.to_path_buf()));
            }
            Err(error) => self.show_error(error, cx),
        }
    }

    fn enqueue(&mut self, index: usize, cx: &mut Context<Self>) {
        let item = self.items[index].clone();
        if self.playing.is_none() {
            self.start_audio(&item, cx);
        } else if self.playing.as_ref() != Some(&item.path)
            && !self.queue.iter().any(|i| i.path == item.path)
        {
            self.queue.push_back(item);
            cx.notify();
        }
    }

    fn play_next(&mut self, cx: &mut Context<Self>) {
        if let Some(item) = self.queue.pop_front() {
            self.start_audio(&item, cx);
        }
    }

    fn read_part(&mut self, index: usize, cx: &mut Context<Self>) {
        if self.reader.as_ref().is_some_and(|r| r.loading) {
            return;
        }
        self.release_part(cx);
        let Some(reader) = self.reader.as_mut() else {
            return;
        };
        let is_photo = self.kind == Kind::Photos;
        if is_photo {
            let Some(item) = reader
                .photos
                .get(index)
                .and_then(|index| self.items.get(*index))
            else {
                return;
            };
            reader.item = item.clone();
        }
        reader.index = index;
        reader.part = None;
        reader.loading = true;
        self.notice = None;
        let mut count = reader.count;
        let item = reader.item.clone();
        self.generation += 1;
        let generation = self.generation;
        let task = cx.background_executor().spawn(async move {
            if is_photo {
                return (count, index, content::photo(&item));
            }
            if count == 0 {
                match content::publication_parts(&item) {
                    Ok(parts) => count = parts,
                    Err(error) => return (0, 0, Err(error)),
                }
            }
            let index = index.min(count - 1);
            (count, index, content::publication_part(&item, index))
        });
        cx.spawn(async move |this, cx| {
            let (count, index, result) = task.await;
            let _ = this.update(cx, |this, cx| {
                if this.generation != generation {
                    return;
                }
                let Some(reader) = this.reader.as_mut() else {
                    return;
                };
                reader.loading = false;
                reader.count = count;
                reader.index = index;
                match result {
                    Ok(part) => {
                        reader.part = Some(part);
                        if !is_photo {
                            this.save_position(cx);
                        }
                    }
                    Err(error) => this.show_error(error, cx),
                }
                cx.notify();
            });
        })
        .detach();
        cx.notify();
    }

    fn save_position(&mut self, cx: &mut Context<Self>) {
        let Some(reader) = &self.reader else {
            return;
        };
        let path = reader.item.path.clone();
        let index = reader.index;
        let finished = index + 1 == reader.count;
        match content::write_preferences(&self.key, |preferences| {
            if finished {
                preferences.finished.insert(path.clone());
            } else {
                preferences.finished.remove(&path);
            }
            preferences.position.insert(path, index);
            Ok(())
        }) {
            Ok(preferences) => self.preferences = preferences,
            Err(error) => self.show_error(error, cx),
        }
    }

    fn step(&mut self, direction: isize, cx: &mut Context<Self>) {
        if let Some(reader) = &self.reader
            && let Some(index) = reader.index.checked_add_signed(direction)
            && index < reader.count
        {
            self.read_part(index, cx);
        }
    }

    fn close_reader(&mut self, cx: &mut Context<Self>) {
        self.release_part(cx);
        self.generation += 1;
        self.reader = None;
        self.notice = None;
        cx.notify();
    }

    fn button(
        id: impl Into<gpui::ElementId>,
        label: impl Into<SharedString>,
        enabled: bool,
        selected: bool,
        cx: &mut Context<Self>,
        action: impl Fn(&mut Self, &mut Context<Self>) + Clone + 'static,
    ) -> Stateful<Div> {
        div()
            .id(id)
            .px_3()
            .py_2()
            .rounded_lg()
            .text_sm()
            .line_height(px(20.))
            .flex()
            .items_center()
            .justify_center()
            .gap_2()
            .border_1()
            .border_color(theme::border())
            .bg(if selected {
                theme::accent()
            } else {
                theme::surface()
            })
            .text_color(if selected {
                theme::accent_foreground()
            } else {
                theme::text()
            })
            .when(!enabled, |b| b.opacity(0.4))
            .when(enabled, |b| {
                b.tab_index(0)
                    .cursor_pointer()
                    .hover(|s| s.border_color(theme::muted()))
                    .active(|s| s.opacity(0.8))
                    .focus(|s| s.border_color(theme::accent()))
                    .on_click(cx.listener(move |this, event: &gpui::ClickEvent, _, cx| {
                        if event.standard_click() {
                            action(this, cx);
                        }
                    }))
            })
            .child(label.into())
    }

    fn card(&self, index: usize, width: f32, cx: &mut Context<Self>) -> Stateful<Div> {
        let item = &self.items[index];
        let photo = self.kind == Kind::Photos;
        let height = if photo {
            width - 2.
        } else {
            (width - 2.) / 1.55
        };
        let radius = if photo {
            theme::radius::xl()
        } else {
            theme::radius::xxl()
        };
        let mut art = div()
            .relative()
            .w_full()
            .h(px(height))
            .overflow_hidden()
            .rounded_t(radius)
            .bg(theme::surface_2())
            .group_hover("shelf-card", |s| s.bg(theme::surface_3()))
            .flex()
            .items_center()
            .justify_center();
        if let Some(image) = self.thumbs.get(&index) {
            art = art.child(
                img(image.clone())
                    .size_full()
                    .rounded_t(radius)
                    .object_fit(ObjectFit::Cover),
            );
            if item.folder() {
                art = art.child(
                    div()
                        .absolute()
                        .bottom_3()
                        .left_3()
                        .child(svg().path("folders").size_6().text_color(theme::text())),
                );
            }
        } else {
            art = art.child(media_icon(
                self.kind,
                item.folder(),
                if photo && !item.folder() { 36. } else { 40. },
            ));
        }
        let mut label = div().p_3().min_w_0().child(
            div()
                .flex()
                .items_start()
                .gap_2()
                .child(
                    div()
                        .min_w_0()
                        .flex_1()
                        .truncate()
                        .text_sm()
                        .when(!photo, |v| v.font_weight(gpui::FontWeight::SEMIBOLD))
                        .child(item.title.clone()),
                )
                .when(!photo, |v| {
                    v.child(
                        div()
                            .rounded_sm()
                            .bg(theme::surface_2())
                            .px(px(6.))
                            .py(px(2.))
                            .text_color(theme::muted())
                            .text_size(px(10.))
                            .child(item.extension.to_uppercase()),
                    )
                }),
        );
        if !photo {
            let desc = if !item.creator().is_empty() {
                item.creator()
            } else if !item.collection().is_empty() {
                item.collection()
            } else {
                &item.relative_path
            };
            label = label.child(
                div()
                    .mt(px(6.))
                    .truncate()
                    .text_xs()
                    .text_color(theme::muted())
                    .child(desc.to_owned()),
            );
            if let Some(tags) = &item.info {
                let mut meta = vec![];
                if self.kind == Kind::Music && tags.track > 0 {
                    meta.push(format!("Track {}", tags.track));
                }
                if self.kind == Kind::Music && tags.disc > 0 {
                    meta.push(format!("Disc {}", tags.disc));
                }
                if tags.duration > 0. {
                    meta.push(duration(tags.duration as u64));
                }
                if !meta.is_empty() {
                    label = label.child(
                        div()
                            .mt(px(6.))
                            .text_size(px(11.))
                            .text_color(theme::muted())
                            .child(meta.join("  ")),
                    );
                }
            }
            let finished = self.preferences.finished.contains(&item.path);
            let audio = self
                .preferences
                .audio
                .get(&item.path)
                .copied()
                .unwrap_or_default();
            let position = self
                .preferences
                .position
                .get(&item.path)
                .copied()
                .unwrap_or_default();
            if finished || audio > 0 || position > 0 {
                let total = item.info.as_ref().map_or(0., |t| t.duration);
                let progress = if finished {
                    1.
                } else if audio > 0 && total > 0. {
                    (audio as f64 / total).clamp(0., 1.) as f32
                } else {
                    0.15
                };
                let text = if finished {
                    "Finished".into()
                } else if audio > 0 {
                    format!("{} played", duration(audio))
                } else {
                    format!(
                        "{} {}",
                        if item.extension == "epub" {
                            "Chapter"
                        } else {
                            "Page"
                        },
                        position + 1
                    )
                };
                label = label
                    .child(
                        div()
                            .mt_2()
                            .h_1()
                            .rounded_full()
                            .bg(theme::surface_3())
                            .child(
                                div()
                                    .h_full()
                                    .w(gpui::relative(progress))
                                    .rounded_full()
                                    .bg(theme::accent()),
                            ),
                    )
                    .child(
                        div()
                            .mt_1()
                            .text_size(px(11.))
                            .text_color(theme::muted())
                            .child(text),
                    );
            }
        }
        let entry = div()
            .id(("open-shelf-item", index))
            .min_w_0()
            .rounded(radius)
            .when(!self.scanning, |v| {
                v.tab_index(0)
                    .cursor_pointer()
                    .focus(|s| s.bg(theme::active_bg()))
                    .active(|s| s.opacity(0.85))
                    .on_click(cx.listener(move |this, e: &gpui::ClickEvent, _, cx| {
                        if e.standard_click() {
                            this.open(index, cx);
                        }
                    }))
            })
            .child(art)
            .child(label);
        div()
            .id(("shelf-card", index))
            .group("shelf-card")
            .w(px(width))
            .min_w_0()
            .flex_shrink_0()
            .rounded(radius)
            .overflow_hidden()
            .bg(theme::surface())
            .border_1()
            .border_color(theme::border())
            .hover(|s| s.border_color(theme::accent_alpha(0.6)))
            .child(entry)
            .when(self.kind.audio(), |v| {
                v.child(
                    div()
                        .px_3()
                        .py_2()
                        .flex()
                        .gap_2()
                        .border_t_1()
                        .border_color(theme::border())
                        .child(
                            Self::button(
                                ("shelf-play", index),
                                "Play",
                                !self.scanning,
                                true,
                                cx,
                                move |this, cx| this.open(index, cx),
                            )
                            .flex_1()
                            .text_xs()
                            .py(px(6.)),
                        )
                        .child(
                            Self::button(
                                ("shelf-queue", index),
                                "Queue",
                                !self.scanning,
                                false,
                                cx,
                                move |this, cx| this.enqueue(index, cx),
                            )
                            .flex_1()
                            .text_xs()
                            .py(px(6.)),
                        ),
                )
            })
    }

    fn browse(&self, viewport: f32, cx: &mut Context<Self>) -> impl IntoElement {
        let pages = self.matches.len().div_ceil(PAGE_SIZE);
        let (edge, available) = frame(viewport);
        let padding = if viewport >= 768. { 40. } else { 24. };
        let photo = self.kind == Kind::Photos;
        let columns = if !photo {
            if viewport >= 1280. {
                4
            } else if viewport >= 1024. {
                3
            } else if viewport >= 640. {
                2
            } else {
                1
            }
        } else if viewport >= 1280. {
            6
        } else if viewport >= 1024. {
            5
        } else if viewport >= 640. {
            3
        } else {
            2
        };
        let width =
            ((available - padding * 2. - (columns - 1) as f32 * if photo { 12. } else { 16. })
                / columns as f32)
                .floor()
                .max(1.);
        let mut header = div()
            .flex()
            .items_center()
            .flex_wrap()
            .gap_2()
            .child(
                div()
                    .id("shelf-search-toggle")
                    .size(px(40.))
                    .tab_index(0)
                    .flex()
                    .justify_center()
                    .items_center()
                    .rounded_full()
                    .bg(theme::surface())
                    .cursor_pointer()
                    .hover(|s| s.bg(theme::surface_3()))
                    .focus(|s| s.bg(theme::active_bg()))
                    .child(svg().path("search").size_5().text_color(theme::text()))
                    .on_click(cx.listener(|this, _, window, cx| {
                        this.show_search = !this.show_search;
                        if this.show_search {
                            this.search.read(cx).focus_handle(cx).focus(window);
                        } else {
                            this.search.update(cx, |s, cx| s.set_value("", cx));
                        }
                        cx.notify();
                    })),
            )
            .when(self.show_search, |h| {
                h.child(div().w(px(220.)).child(self.search.clone()))
            });
        for (i, path) in self.roots().iter().enumerate() {
            let root = path.clone();
            header = header.child(Self::button(
                ("shelf-root", i),
                if photo {
                    folder_name(path)
                } else {
                    format!(
                        "{}   {}",
                        folder_name(path),
                        self.root_counts.get(path).copied().unwrap_or(0)
                    )
                },
                true,
                !self.all && self.root.as_ref() == Some(path),
                cx,
                move |this, cx| this.location(Some(root.clone()), PathBuf::new(), cx),
            ));
        }
        if !self.roots().is_empty() {
            header = header.child(Self::button(
                "all-media",
                if photo { "All photos" } else { "All folders" },
                true,
                self.all,
                cx,
                |this, cx| this.location(None, PathBuf::new(), cx),
            ));
        }
        header = header.child(div().flex_1()).child(Self::button(
            "add-media-folder",
            "+  Add folder",
            !self.scanning,
            true,
            cx,
            Self::add_folder,
        ));
        if self.root.is_some() {
            header = header
                .child(if self.scanning {
                    Self::button("cancel-scan", "Cancel", true, false, cx, |this, cx| {
                        this.scan_cancel.store(true, Ordering::Relaxed);
                        this.generation += 1;
                        this.scanning = false;
                        this.filter(cx);
                    })
                } else {
                    Self::button("refresh-media", "Scan", true, false, cx, Self::scan)
                })
                .child(Self::button(
                    "remove-media",
                    "Remove folder",
                    !self.scanning,
                    false,
                    cx,
                    |this, cx| {
                        this.confirming = this.root.clone();
                        cx.notify();
                    },
                ));
        }
        let mut body = div()
            .flex()
            .flex_col()
            .px(px(padding))
            .pb(px(96.))
            .child(header);
        if !photo && !self.roots().is_empty() {
            if let Some(root) = &self.root {
                let count = self.root_counts.get(root).copied().unwrap_or_default();
                body = body.child(
                    div()
                        .mt_3()
                        .flex()
                        .gap_2()
                        .items_center()
                        .text_xs()
                        .text_color(theme::muted())
                        .child(svg().path("folders").size_4().text_color(theme::muted()))
                        .child(div().flex_1().truncate().child(root.display().to_string()))
                        .child(format!(
                            "{count} {}{}",
                            self.kind.singular(),
                            if count == 1 { "" } else { "s" }
                        )),
                );
            }
            body = body.child(div().mt_3().flex().gap_2().flex_wrap().children(
                ShelfView::options(self.kind).iter().map(|&(view, title)| {
                    Self::button(
                        title,
                        title,
                        true,
                        view == self.view,
                        cx,
                        move |this, cx| {
                            this.view = view;
                            this.filter(cx);
                        },
                    )
                }),
            ));
            if !self.queue.is_empty() {
                body = body.child(
                    div()
                        .mt_4()
                        .rounded_xl()
                        .p_3()
                        .bg(theme::surface())
                        .child(
                            div()
                                .flex()
                                .gap_2()
                                .items_center()
                                .child(
                                    div()
                                        .flex_1()
                                        .text_sm()
                                        .child(format!("Queue ({})", self.queue.len())),
                                )
                                .child(Self::button(
                                    "queue-next",
                                    "Play next",
                                    true,
                                    false,
                                    cx,
                                    Self::play_next,
                                ))
                                .child(Self::button(
                                    "clear-queue",
                                    "Clear",
                                    true,
                                    false,
                                    cx,
                                    |this, cx| {
                                        this.queue.clear();
                                        cx.notify();
                                    },
                                )),
                        )
                        .children(self.queue.iter().enumerate().map(|(i, item)| {
                            div()
                                .flex()
                                .items_center()
                                .gap_2()
                                .child(
                                    div()
                                        .flex_1()
                                        .truncate()
                                        .text_sm()
                                        .child(item.title.clone()),
                                )
                                .child(Self::button(
                                    ("remove-queue", i),
                                    "Remove",
                                    true,
                                    false,
                                    cx,
                                    move |this, cx| {
                                        this.queue.remove(i);
                                        cx.notify();
                                    },
                                ))
                        })),
                );
            }
        }
        if !self.folder.as_os_str().is_empty()
            && let Some(root) = &self.root
        {
            let mut crumbs = div().mt_3().flex().items_center().flex_wrap().gap_2();
            for (i, path) in self
                .folder
                .ancestors()
                .collect::<Vec<_>>()
                .into_iter()
                .rev()
                .enumerate()
            {
                let target = path.to_path_buf();
                let root = root.clone();
                let label = if i == 0 {
                    folder_name(&root)
                } else {
                    folder_name(path)
                };
                if i > 0 {
                    crumbs = crumbs.child("›");
                }
                crumbs = crumbs.child(Self::button(
                    ("crumb", i),
                    label,
                    true,
                    false,
                    cx,
                    move |this, cx| this.location(Some(root.clone()), target.clone(), cx),
                ));
            }
            body = body.child(crumbs);
        }
        if let Some(path) = &self.confirming {
            let remove = path.clone();
            body = body.child(
                div()
                    .mt_4()
                    .p_4()
                    .rounded_xl()
                    .bg(theme::surface())
                    .child(format!("Remove {}?", folder_name(path)))
                    .child(
                        div()
                            .mt_2()
                            .text_sm()
                            .text_color(theme::muted())
                            .child("Your original files will stay on disk."),
                    )
                    .child(
                        div()
                            .mt_3()
                            .flex()
                            .gap_2()
                            .child(Self::button(
                                "cancel-remove",
                                "Cancel",
                                true,
                                false,
                                cx,
                                |this, cx| {
                                    this.confirming = None;
                                    cx.notify();
                                },
                            ))
                            .child(Self::button(
                                "confirm-remove",
                                "Remove folder",
                                true,
                                true,
                                cx,
                                move |this, cx| this.remove_folder(&remove, cx),
                            )),
                    ),
            );
        }
        if let Some(error) = &self.notice {
            body = body.child(
                div()
                    .mt_5()
                    .p_3()
                    .rounded_lg()
                    .border_1()
                    .border_color(theme::error())
                    .text_sm()
                    .text_color(theme::error())
                    .child(error.clone()),
            );
        }
        if self.roots().is_empty() {
            let (title, description) = if photo {
                (
                    "Add a photo folder".to_owned(),
                    "Loom keeps nested folders and scans JPEG, PNG, and WebP files.".to_owned(),
                )
            } else {
                (format!("Add a {} folder",self.kind.singular()),"Choose a folder to scan. Loom keeps the folder structure and does not move or change the original files.".to_owned())
            };
            body = body.child(
                div()
                    .mt_10()
                    .border_1()
                    .border_color(theme::border())
                    .bg(theme::surface())
                    .rounded_2xl()
                    .p_10()
                    .flex()
                    .flex_col()
                    .items_center()
                    .text_center()
                    .child(media_icon(self.kind, false, 40.))
                    .child(
                        div()
                            .mt_4()
                            .text_lg()
                            .font_weight(gpui::FontWeight::MEDIUM)
                            .child(title),
                    )
                    .child(
                        div()
                            .mt_2()
                            .text_sm()
                            .text_color(theme::muted())
                            .child(description),
                    )
                    .child(
                        Self::button(
                            "choose-media-folder",
                            "Choose folder",
                            true,
                            true,
                            cx,
                            Self::add_folder,
                        )
                        .mt_6()
                        .px_4(),
                    ),
            );
        } else if self.scanning || self.visible.is_empty() {
            let message = if self.scanning {
                "Reading media folders…"
            } else if !self.query.is_empty() && self.kind == Kind::Photos {
                "No matches on this photo page."
            } else if !self.query.is_empty() {
                "No matching files."
            } else if self.kind == Kind::Photos {
                "No photos in this folder."
            } else {
                "No files in this folder."
            };
            body = body.child(
                div()
                    .mt_10()
                    .text_sm()
                    .text_color(theme::muted())
                    .child(message),
            );
        } else {
            if !photo {
                body = body.child(div().mt_8().flex().flex_col().gap_10().children(
                    self.groups.iter().map(|(name, indices)| {
                        let n = indices.len();
                        div()
                            .child(
                                div()
                                    .mb_4()
                                    .flex()
                                    .justify_between()
                                    .items_center()
                                    .gap_3()
                                    .child(
                                        div()
                                            .truncate()
                                            .text_lg()
                                            .font_weight(gpui::FontWeight::SEMIBOLD)
                                            .child(name.clone()),
                                    )
                                    .child(div().text_xs().text_color(theme::muted()).child(
                                        format!(
                                            "{n} {}{}",
                                            self.kind.singular(),
                                            if n == 1 { "" } else { "s" }
                                        ),
                                    )),
                            )
                            .child(
                                div()
                                    .flex()
                                    .flex_wrap()
                                    .gap_4()
                                    .children(indices.iter().map(|&i| self.card(i, width, cx))),
                            )
                    }),
                ));
            } else {
                body = body.child(
                    div()
                        .mt_6()
                        .flex()
                        .flex_wrap()
                        .gap_3()
                        .children(self.visible.iter().map(|&i| self.card(i, width, cx))),
                );
            }
        }
        if pages > 1 {
            body = body.child(
                div()
                    .mt_8()
                    .flex()
                    .items_center()
                    .justify_center()
                    .gap_4()
                    .child(Self::button(
                        "shelf-prev",
                        "Previous",
                        self.page > 0,
                        false,
                        cx,
                        |this, cx| {
                            this.page = this.page.saturating_sub(1);
                            this.update_page(cx);
                        },
                    ))
                    .child(
                        div()
                            .text_sm()
                            .text_color(theme::muted())
                            .child(format!("Page {} of {pages}", self.page + 1)),
                    )
                    .child(Self::button(
                        "shelf-next",
                        "Next",
                        self.page + 1 < pages,
                        false,
                        cx,
                        |this, cx| {
                            this.page += 1;
                            this.update_page(cx);
                        },
                    )),
            );
        }
        div()
            .id("media-shelf-browser")
            .track_scroll(&self.scroll)
            .flex_1()
            .min_h_0()
            .overflow_y_scroll().restrict_scroll_axis()
            .px(px(edge))
            .pt_4()
            .child(body)
    }

    fn reader(&self, reader: &Reader, cx: &mut Context<Self>) -> impl IntoElement {
        let (index, count) = (reader.index, reader.count);
        let unit = if self.kind == Kind::Photos {
            "Photo"
        } else if reader.item.extension == "epub" {
            "Chapter"
        } else {
            "Page"
        };
        div()
            .id("media-shelf-reader")
            .track_focus(&self.reader_focus)
            .bg(gpui::black())
            .flex_1()
            .min_h_0()
            .flex()
            .flex_col()
            .gap_4()
            .p_4()
            .on_key_down(cx.listener(|this, event: &KeyDownEvent, _, cx| {
                match event.keystroke.key.as_str() {
                    "escape" => this.close_reader(cx),
                    "left" => this.step(-1, cx),
                    "right" => this.step(1, cx),
                    _ => {}
                }
            }))
            .child(
                div()
                    .flex()
                    .items_center()
                    .gap_3()
                    .child(
                        div()
                            .flex_1()
                            .min_w_0()
                            .child(
                                div()
                                    .truncate()
                                    .text_base()
                                    .font_weight(gpui::FontWeight::SEMIBOLD)
                                    .child(reader.item.title.clone()),
                            )
                            .when_some(
                                Path::new(&reader.item.relative_path)
                                    .parent()
                                    .filter(|p| !p.as_os_str().is_empty()),
                                |v, path| {
                                    v.child(
                                        div()
                                            .text_sm()
                                            .truncate()
                                            .text_color(theme::muted())
                                            .child(path.display().to_string()),
                                    )
                                },
                            ),
                    )
                    .child(
                        Self::button(
                            "close-media-reader",
                            "×",
                            true,
                            false,
                            cx,
                            Self::close_reader,
                        )
                        .rounded_full(),
                    ),
            )
            .child(match &reader.part {
                Some(Part::Image(image)) => div()
                    .flex_1()
                    .min_h_0()
                    .w_full()
                    .bg(gpui::black())
                    .child(
                        img(image.clone())
                            .size_full()
                            .object_fit(ObjectFit::Contain),
                    )
                    .into_any_element(),
                Some(Part::Chapter(blocks)) => div()
                    .id(("chapter-text", index as u32))
                    .flex_1()
                    .min_h_0()
                    .overflow_y_scroll().restrict_scroll_axis()
                    .child(
                        div()
                            .mx_auto()
                            .w_full()
                            .max_w(px(720.))
                            .p_6()
                            .flex()
                            .flex_col()
                            .gap_4()
                            .children(blocks.iter().map(|block| {
                                match block {
                                    ChapterBlock::Text(text) => {
                                        div().text_size(px(17.)).child(text.clone())
                                    }
                                    ChapterBlock::Heading(text) => div()
                                        .text_xl()
                                        .font_weight(gpui::FontWeight::SEMIBOLD)
                                        .child(text.clone()),
                                    ChapterBlock::Illustration(image, alt) => div()
                                        .flex()
                                        .flex_col()
                                        .gap_1()
                                        .child(
                                            img(image.clone())
                                                .w_full()
                                                .h(px(320.))
                                                .object_fit(ObjectFit::Contain),
                                        )
                                        .when(!alt.is_empty(), |el| {
                                            el.child(div().text_sm().child(alt.clone()))
                                        }),
                                }
                            })),
                    )
                    .into_any_element(),
                None => div()
                    .flex_1()
                    .min_h_0()
                    .flex()
                    .items_center()
                    .justify_center()
                    .when(reader.loading, |view| view.child("Opening…"))
                    .into_any_element(),
            })
            .child(
                div()
                    .flex()
                    .gap_3()
                    .items_center()
                    .justify_center()
                    .child(Self::button(
                        "previous-media-part",
                        "Previous",
                        !reader.loading && index > 0 && count > 0,
                        false,
                        cx,
                        |this, cx| this.step(-1, cx),
                    ))
                    .when(count > 0, |view| {
                        view.child(div().text_sm().text_color(theme::muted()).child(
                            if self.kind == Kind::Photos {
                                format!("{} of {count} on this page", index + 1)
                            } else {
                                format!("{unit} {} of {count}", index + 1)
                            },
                        ))
                    })
                    .child(Self::button(
                        "next-media-part",
                        "Next",
                        !reader.loading && index + 1 < count,
                        false,
                        cx,
                        |this, cx| this.step(1, cx),
                    )),
            )
    }
}

impl Render for MediaShelf {
    fn render(&mut self, window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        if std::mem::take(&mut self.focus_reader) {
            self.reader_focus.focus(window);
        }
        div()
            .id("media-shelf")
            .track_focus(&self.focus)
            .tab_group()
            .flex_1()
            .min_h_0()
            .flex()
            .flex_col()
            .bg(theme::bg())
            .text_color(theme::text())
            .on_key_down(cx.listener(|this, event: &KeyDownEvent, window, cx| {
                match event.keystroke.key.as_str() {
                    "tab" if event.keystroke.modifiers.shift => window.focus_prev(),
                    "tab" => window.focus_next(),
                    "escape" if this.confirming.take().is_some() => cx.notify(),
                    "escape" if this.show_search => {
                        this.show_search = false;
                        this.search.update(cx, |s, cx| s.set_value("", cx));
                        this.focus.focus(window);
                        cx.notify();
                    }
                    _ => return,
                }
                cx.stop_propagation();
            }))
            .when(self.reader.is_none(), |view| {
                view.child(
                    div()
                        .h(px(96.))
                        .flex_shrink_0()
                        .flex()
                        .items_center()
                        .justify_center()
                        .child(
                            div()
                                .p_1()
                                .rounded_full()
                                .bg(theme::panel())
                                .border_1()
                                .border_color(theme::panel_border())
                                .flex()
                                .children(Kind::ALL.into_iter().map(|kind| {
                                    Self::button(
                                        kind.label(),
                                        kind.label(),
                                        true,
                                        false,
                                        cx,
                                        move |this, cx| this.select(kind, cx),
                                    )
                                    .rounded_full()
                                    .border_0()
                                    .px_4()
                                    .text_xs()
                                    .font_weight(gpui::FontWeight::SEMIBOLD)
                                    .bg(if kind == self.kind {
                                        theme::text()
                                    } else {
                                        gpui::transparent_black().into()
                                    })
                                    .text_color(
                                        if kind == self.kind {
                                            theme::accent_foreground()
                                        } else {
                                            theme::muted()
                                        },
                                    )
                                })),
                        ),
                )
            })
            .when(self.reader.is_some(), |v| {
                v.when_some(self.notice.clone(), |v, msg| {
                    v.child(div().px_4().py_2().text_color(theme::error()).child(msg))
                })
            })
            .child(if let Some(reader) = &self.reader {
                self.reader(reader, cx).into_any_element()
            } else {
                self.browse(window.viewport_size().width.into(), cx)
                    .into_any_element()
            })
    }
}

pub(crate) fn frame(viewport: f32) -> (f32, f32) {
    let rail = if crate::appearance::classic() {
        192.
    } else {
        80.
    };
    let inset = (viewport * 0.026).clamp(32., 56.);
    let edge = inset.max((viewport - rail - 1440. - inset * 2.) / 2.);
    (edge, (viewport - rail - edge * 2.).max(1.))
}

fn duration(seconds: u64) -> String {
    if seconds >= 3600 {
        format!(
            "{}:{:02}:{:02}",
            seconds / 3600,
            seconds / 60 % 60,
            seconds % 60
        )
    } else {
        format!("{}:{:02}", seconds / 60, seconds % 60)
    }
}

fn folder_name(path: &Path) -> String {
    path.file_name()
        .unwrap_or(path.as_os_str())
        .to_string_lossy()
        .into_owned()
}

fn media_icon(kind: Kind, folder: bool, extent: f32) -> impl IntoElement {
    if folder {
        return svg()
            .path("folders")
            .size(px(extent))
            .text_color(theme::muted())
            .into_any_element();
    }
    let paths: &[&[(f32, f32)]] = match kind {
        Kind::Photos => &[
            &[(3., 3.), (21., 3.), (21., 21.), (3., 21.), (3., 3.)],
            &[(3., 17.), (8., 12.), (12., 16.), (16., 11.), (21., 16.)],
            &[(14., 8.), (15., 7.), (16., 8.), (15., 9.), (14., 8.)],
        ],
        Kind::Music | Kind::Audiobooks => &[
            &[(9., 18.), (9., 5.), (20., 3.), (20., 16.)],
            &[
                (9., 17.),
                (5., 17.),
                (3., 19.),
                (4., 21.),
                (7., 21.),
                (9., 19.),
                (9., 17.),
            ],
            &[
                (20., 15.),
                (16., 15.),
                (14., 17.),
                (15., 19.),
                (18., 19.),
                (20., 17.),
                (20., 15.),
            ],
        ],
        Kind::Books | Kind::Comics => &[&[
            (12., 6.),
            (8., 4.),
            (2., 4.),
            (2., 19.),
            (8., 19.),
            (12., 21.),
            (16., 19.),
            (22., 19.),
            (22., 4.),
            (16., 4.),
            (12., 6.),
            (12., 21.),
        ]],
    };
    gpui::canvas(
        |_, _, _| (),
        move |bounds, _, window, _| {
            let mut path = gpui::PathBuilder::stroke(px(extent / 15.));
            for line in paths {
                for (i, &(x, y)) in line.iter().enumerate() {
                    let p = bounds.origin + gpui::point(px(x * extent / 24.), px(y * extent / 24.));
                    if i == 0 {
                        path.move_to(p);
                    } else {
                        path.line_to(p);
                    }
                }
            }
            if let Ok(path) = path.build() {
                window.paint_path(path, theme::muted());
            }
        },
    )
    .size(px(extent))
    .into_any_element()
}
