use crate::ui::ScrollAxisExt as _;
use super::*;
use std::cmp::Ordering;

#[derive(Clone, Copy)]
pub(super) enum Order {
    Library,
    Title,
    Recent,
    Year,
    Rating,
}

impl Order {
    pub(super) fn compare(self, a: &Title, b: &Title) -> Ordering {
        match self {
            Self::Library => Ordering::Equal,
            Self::Title => Ordering::Equal,
            Self::Recent => b
                .created_at
                .unwrap_or_default()
                .total_cmp(&a.created_at.unwrap_or_default()),
            Self::Year => b.year.cmp(&a.year),
            Self::Rating => b
                .rating
                .unwrap_or_default()
                .total_cmp(&a.rating.unwrap_or_default()),
        }
    }

    fn next(self) -> Self {
        match self {
            Self::Library => Self::Title,
            Self::Title => Self::Recent,
            Self::Recent => Self::Year,
            Self::Year => Self::Rating,
            Self::Rating => Self::Library,
        }
    }

    fn label(self) -> &'static str {
        match self {
            Self::Library => "Library order",
            Self::Title => "Title A–Z",
            Self::Recent => "Recently added",
            Self::Year => "Release year",
            Self::Rating => "Highest rated",
        }
    }
}

pub(super) struct Shelf {
    name: &'static str,
    more: Option<Section>,
    indexes: Vec<usize>,
}

impl Library {
    pub(super) fn order_button(&self, cx: &mut Context<Self>) -> Stateful<Div> {
        button("order", false, false)
            .child(format!("Sort · {}", self.order.label()))
            .on_click(cx.listener(|this, _, _, cx| {
                this.order = this.order.next();
                this.filter(true);
                this.build_home(cx);
                cx.notify();
            }))
    }

    pub(super) fn build_home(&mut self, cx: &mut Context<Self>) {
        if self.section != Section::Home {
            return;
        }
        let mut rows = [
            Shelf {
                name: "Continue Watching",
                more: Some(Section::Continue),
                indexes: Vec::new(),
            },
            Shelf {
                name: "My List",
                more: Some(Section::List),
                indexes: Vec::new(),
            },
            Shelf {
                name: "Anime",
                more: Some(Section::Anime),
                indexes: Vec::new(),
            },
            Shelf {
                name: "TV Shows",
                more: Some(Section::Series),
                indexes: Vec::new(),
            },
            Shelf {
                name: "Movies",
                more: Some(Section::Movies),
                indexes: Vec::new(),
            },
            Shelf {
                name: "Other media",
                more: Some(Section::Other),
                indexes: Vec::new(),
            },
        ];
        for (i, item) in self.items.iter().enumerate() {
            if self.grouped_episode(item) || !self.matches_library_filter(item) {
                continue;
            }
            if self.watch_state(item).continue_at.is_some() {
                rows[0].indexes.push(i);
            }
            if item.saved || item.favorite {
                rows[1].indexes.push(i);
            }
            let group = if item.anime && matches!(item.kind.as_str(), "series" | "movie") {
                2
            } else {
                match item.kind.as_str() {
                    "series" => 3,
                    "movie" => 4,
                    _ => 5,
                }
            };
            rows[group].indexes.push(i);
        }
        for row in &mut rows {
            row.indexes.sort_by(|&a, &b| {
                let ordering = if row.more == Some(Section::Continue) {
                    self.watch_state(&self.items[b])
                        .continue_at
                        .unwrap_or_default()
                        .total_cmp(
                            &self
                                .watch_state(&self.items[a])
                                .continue_at
                                .unwrap_or_default(),
                        )
                } else {
                    self.display_order(a,b).then_with(|| if row.more == Some(Section::List) {
                        self.items[a].list_order.cmp(&self.items[b].list_order)
                    } else { Ordering::Equal })
                };
                ordering.then_with(|| self.searchable[a].cmp(&self.searchable[b]))
            });
            row.indexes
                .truncate(if row.more == Some(Section::Continue) {
                    5
                } else {
                    24
                });
        }
        let rows_only_other = rows[..5].iter().all(|row| row.indexes.is_empty());
        self.home = rows
            .into_iter()
            .filter(|row| !row.indexes.is_empty() && (row.more != Some(Section::Other) || crate::appearance::classic() || rows_only_other))
            .collect();
        self.hero_index = self
            .hero_index
            .min(self.hero_titles().len().saturating_sub(1));
        cx.notify();
    }

    pub(super) fn display_order(&self,a:usize,b:usize) -> Ordering {
        if !matches!(self.order, Order::Library) { return self.order.compare(&self.items[a],&self.items[b]); }
        let rank = |i:usize| if self.watch[i].watched { 2 } else if self.items[i].new_badge.is_some() {0} else {1};
        rank(a).cmp(&rank(b)).then_with(|| if rank(a) == 0 && rank(b) == 0 {
            self.items[b].badge_time.unwrap_or_default().total_cmp(&self.items[a].badge_time.unwrap_or_default())
        } else {Ordering::Equal}).then_with(||self.items[a].library_order.cmp(&self.items[b].library_order))
    }

    pub(super) fn frame_inset(&self,window:&Window)->Pixels {
        if crate::appearance::classic() {return px(24.);}
        let width = window.viewport_size().width;
        let inset = (width * 0.026).clamp(px(32.),px(56.));
        inset + inset.max((width - px(80.+1440.) - inset*2.) * 0.5)
    }

    fn hero_titles(&self) -> &[usize] {
        for section in [
            Section::Continue,
            Section::Anime,
            Section::Series,
            Section::Movies,
            Section::Other,
        ] {
            if section == Section::Continue && self.featured_hero {continue;}
            if let Some(shelf) = self.home.iter().find(|s| s.more == Some(section)) {
                return &shelf.indexes[..shelf
                    .indexes
                    .len()
                    .min(if section == Section::Continue { 1 } else { 6 })];
            }
        }
        &[]
    }

    fn select_hero(&mut self, index: usize, cx: &mut Context<Self>) {
        if index != self.hero_index && index < self.hero_titles().len() {
            self.previous_hero = self.hero_titles().get(self.hero_index).copied();
            self.hero_index = index;
            self.hero_changed = Instant::now();
            cx.notify();
        }
    }

    fn sync_rotation(&mut self, active:bool, cx:&mut Context<Self>) {
        if !active {
            self.hero_timer = None;
        } else if self.hero_timer.is_none() {
            self.hero_timer = Some(cx.spawn(async move |this,cx| {
                cx.background_executor().timer(Duration::from_secs(8)).await;
                let _ = this.update(cx,|lib,cx| {
                    let count = lib.hero_titles().len();
                    lib.hero_timer = None;
                    if count > 1 && !lib.hero_hover && lib.section == Section::Home && matches!(lib.page,Page::Catalog) {
                        lib.select_hero((lib.hero_index + 1) % count,cx);
                    }
                });
            }));
        }
    }

    fn home_hero(&self, item: &Title, window: &Window, cx: &mut Context<Self>) -> Div {
        let id = item.id.clone();
        let (headline, kicker) = item.title.split_once(':').unwrap_or((&item.title, ""));
        let height = (window.viewport_size().height * 0.76).clamp(px(608.), px(691.2));
        let inset = self.frame_inset(window);
        let i = self.ids[&item.id];
        let mut hero = div().relative().h(height).overflow_hidden().bg(theme::bg());
        let artwork = |i:usize| {
            let id = &self.items[i].id;
            self.backdrop(id).or_else(|| self.posters.get(id)?.image.clone())
        };
        let current = artwork(i);
        if !self.reduced_motion && current.is_some() && self.hero_changed.elapsed() < Duration::from_millis(800) && let Some(previous) = self.previous_hero.and_then(artwork) {
            hero = hero.child(img(previous).absolute().inset_0().size_full().object_fit(ObjectFit::Cover));
        }
        if let Some(image) = current {
            let key = image.id.0;
            let art = img(image).absolute().inset_0().size_full().object_fit(ObjectFit::Cover);
            hero = if self.reduced_motion { hero.child(art) } else { hero.child(art.with_animation(("hero-art",key),
                Animation::new(Duration::from_millis(800)).with_easing(gpui::ease_out_quint()),|img,t| img.opacity(t))) };
        }
        for (angle, start,end,opacity) in [(90.,0.,0.22,0.92),(270.,0.,0.15,0.78),(0.,0.,0.54,1.)] {
            hero = hero.child(div().absolute().inset_0().bg(linear_gradient(angle,linear_color_stop(theme::bg(),start).opacity(opacity),linear_color_stop(theme::bg(),end).opacity(0.))));
        }
        let focus = self.hero_focus.clone();
        let may_rotate = self.hero_titles().len()>1 && !self.hero_hover && !self.reduced_motion && !self.search_open;
        let view = cx.weak_entity();
        hero = hero.child(self.art_interest(Some(i),&[Art::Backdrop,Art::Poster,Art::Logo],cx))
            .child(canvas(move |bounds,w,cx| {
                let active = may_rotate && w.is_window_active() && bounds.intersects(&w.content_mask().bounds) && !focus.contains_focused(w,cx);
                if view.read_with(cx,|lib,_| lib.hero_timer.is_some() != active).unwrap_or(false) {
                    let view = view.clone(); cx.defer(move |cx| {let _ = view.update(cx,|lib,cx| lib.sync_rotation(active,cx));});
                }
            }, |_,_,_,_| {}).absolute().inset_0());
        let mut actions = div().flex().items_center().gap_3().mt_5();
        let play = id.clone();
        actions = actions.child(
            div()
                .id("home-play")
                .tab_index(0)
                .h(px(56.))
                .px_8()
                .rounded_full()
                .flex()
                .items_center()
                .gap_2()
                .cursor_pointer()
                .bg(theme::text())
                .hover(|s| s.opacity(0.92)).active(|s| s.opacity(0.8)).focus(|s|s.border_2().border_color(theme::accent()))
                .text_size(px(16.)).text_color(gpui::black())
                .font_weight(FontWeight::BOLD)
                .child(crate::shell::icon("play", 20., 0x000000))
                .child("Play")
                .on_click(cx.listener(move |this, _, window, cx| {
                    this.open_title(play.clone(), window, cx)
                })),
        );
        // heroActionStyles.ts: rounded-full bg-white/10 backdrop-blur-[12px].
        let mut group = crate::ui::frosted(div(), 12., crate::ui::FULL_ROUND, gpui::hsla(0., 0., 1., 0.10), None)
            .flex()
            .overflow_hidden()
            .items_center();
        for (index, (icon, label)) in [
            (
                if item.saved || item.favorite {
                    "list-active"
                } else {
                    "list"
                },
                "My List",
            ),
            ("watched", "Watched"),
            ("info", "Details"),
        ]
        .into_iter()
        .enumerate()
        {
            let id = id.clone();
            let saved = item.saved || item.favorite;
            let watched = self.watch_state(item).watched;
            if index > 0 { group = group.child(div().w(px(1.)).h(px(24.)).bg(theme::panel_border())); }
            group = group.child(
                div()
                    .id(("hero-action", index))
                    .tab_index(0)
                    .size(px(56.))
                    .flex()
                    .items_center()
                    .justify_center()
                    .cursor_pointer()
                    .focus(|s|s.border_2().border_color(theme::accent())).active(|a| a.bg(theme::active_bg())).hover(|a| a.bg(theme::control_veil()))
                    .tooltip(crate::shell::hint(label))
                    .child(crate::shell::icon(
                        icon,
                        20.,
                        if index == 1 && watched { ACCENT } else { TEXT },
                    ))
                    .on_click(cx.listener(move |this, _, w, cx| match index {
                        0 => cx.emit(LibraryAction::SetWatchlist {
                            id: id.clone(),
                            saved: !saved,
                        }),
                        1 => this.set_title_watched(&id, !watched, cx),
                        _ => this.open_title(id.clone(), w, cx),
                    })),
            );
        }
        actions = actions.child(group);
        let kind = if item.anime {"Anime"} else if item.kind == "series" {"TV Show"} else {item.kind_label()};
        let genres = std::iter::once(kind).chain(item.genres.iter().take(2).map(String::as_str)).collect::<Vec<_>>().join(" · ");
        let mut metadata = div().mt_3().flex().items_center().gap_2().text_size((window.viewport_size().width*0.0135).clamp(px(16.),px(23.2))).font_weight(FontWeight::SEMIBOLD).child(genres);
        for chip in [item.format.as_ref(),item.content_rating.as_ref()].into_iter().flatten() {
            metadata = metadata.child(Self::content_chip(chip));
        }
        let rating = self.rating(item,true);
        let mut stats = div().mt_3().flex().items_center().gap_3().font_weight(FontWeight::SEMIBOLD).text_color(theme::muted());
        if let Some(rating) = rating {stats = stats.child(rating).when(item.year.is_some(),|s| s.child("•"));}
        stats = stats.when_some(item.year.filter(|y|*y>0),|s,y|s.child(y.to_string()));
        if item.kind == "movie" && let Some(seconds) = item.duration.filter(|s|*s >= 30.) {
            let minutes = (seconds/60.).round() as u32;
            let label = match (minutes/60,minutes%60) {(0,m)=>format!("{m}m"),(h,0)=>format!("{h}h"),(h,m)=>format!("{h}h {m}m")};
            stats = stats.child(label);
        }
        let mut dots = div()
            .absolute()
            .right(inset)
            .bottom(px(54.))
            .flex()
            .items_center()
            .gap_2();
        if self.hero_titles().len() > 1 {
            for i in 0..self.hero_titles().len() {
                dots = dots.child(
                    div()
                        .id(("hero-dot", i))
                        .tab_index(0)
                        .h(px(24.))
                        .flex()
                        .items_center()
                        .cursor_pointer()
                        .child(
                            div()
                                .h(px(6.))
                                .w(px(if i == self.hero_index { 32. } else { 6. }))
                                .rounded_full()
                                .bg(rgb(if i == self.hero_index { TEXT } else { MUTED })),
                        )
                        .on_click(cx.listener(move |this, _, _, cx| this.select_hero(i, cx))),
                );
            }
        }
        let logo = self.logos.get(&id).and_then(|entry| entry.image.as_ref());
        let mut copy = div().absolute().left(inset).bottom(px(36.)).w((window.viewport_size().width - inset*2.-px(80.)).min(px(960.))).flex().flex_col();
        if let Some(logo) = logo {
            let size = logo.size(0);
            let ratio = u32::from(size.width) as f32 / (u32::from(size.height).max(1) as f32);
            let max_h = (window.viewport_size().height*0.12).clamp(px(67.2),px(123.2));
            let w = (window.viewport_size().width*0.34).min(px(336.)).min(max_h * ratio);
            copy = copy.child(img(logo.clone()).w(w).h(w / ratio).object_fit(ObjectFit::Contain));
        } else {
            copy = copy.child(div().text_size((window.viewport_size().width*0.042).clamp(px(36.),px(60.))).italic().font_weight(FontWeight::BOLD).text_color(theme::accent()).child(headline.trim().to_owned()))
                .when(!kicker.is_empty(),|v|v.child(div().italic().text_xl().text_color(theme::accent()).child(kicker.trim().to_owned())));
        }
        let summary = item.summary.as_deref().filter(|s| !s.is_empty()).unwrap_or("Dive in to this title and add it to your library for full details and playback.");
        let font = (window.viewport_size().width*0.0135).clamp(px(16.),px(24.8));
        copy = copy.child(metadata).child(div().mt_3().w(relative(0.5)).max_w(px(448.)).h(font*2.9).line_height(font*1.45).text_size(font).line_clamp(2).child(summary.to_owned())).child(stats).child(actions);
        let hero = if !self.reduced_motion && self.previous_hero.is_some() {
            hero.child(copy.with_animation(("hero-copy",i),Animation::new(Duration::from_millis(420)).with_easing(gpui::ease_out_quint()),move |copy,t|copy.left(inset-px(22.*(1.-t))).opacity(t)))
        } else {hero.child(copy)};
        let layer = hero.child(dots).id("home-hero").track_focus(&self.hero_focus)
            .on_hover(cx.listener(|lib,hovered,_,cx| {lib.hero_hover=*hovered;cx.notify();}));
        div().child(layer)
    }

    pub(super) fn home_page(&self, window: &Window, cx: &mut Context<Self>) -> Div {
        let mut page = div()
            .id("home-shelves").track_scroll(&self.home_scroll)
            .overflow_y_scroll().restrict_scroll_axis()
            .flex_1()
            .min_h_0();
        if self.home.is_empty() && self.library_filter != Filter::All {
            return div()
                .flex_1()
                .flex()
                .flex_col()
                .justify_center()
                .items_center()
                .gap_3()
                .child(Self::heading("No titles match this filter"))
                .child("Try another filter to see more of your library.")
                .child(
                    button("clear-filter", false, true)
                        .child("Clear filter")
                        .on_click(cx.listener(|this, _, _, cx| {
                            this.library_filter = Filter::All;
                            this.filter(true);
                            this.build_home(cx);
                            cx.notify();
                        })),
                );
        }
        let classic = crate::appearance::classic();
        if classic && self.home.is_empty() {
            let mut buttons = div().mt_8().flex().gap_3();
            for (kind, label, icon) in [
                ("movies", "Movies", "movie"),
                ("tv", "TV Shows", "tv"),
                ("anime", "Anime", "folders"),
            ] {
                buttons = buttons.child(
                    button(label, false, kind == "movies")
                        .h(px(48.))
                        .px_5()
                        .child(crate::shell::icon(
                            icon,
                            16.,
                            if kind == "movies" { BACKGROUND } else { TEXT },
                        ))
                        .child(label)
                        .on_click(
                            cx.listener(move |_, _, _, cx| cx.emit(LibraryAction::AddFolder(kind))),
                        ),
                );
            }
            return div().flex_1().flex().flex_col().justify_center().items_center().child(div().size(px(80.)).rounded(px(28.)).bg(rgb(PANEL)).flex().items_center().justify_center().child(crate::shell::icon("folders",36.,ACCENT)))
                .child(div().mt_6().text_2xl().font_weight(FontWeight::SEMIBOLD).child("Add your first library folder"))
                .child(div().mt_3().max_w(px(460.)).text_sm().text_color(rgb(MUTED)).text_center().child("Choose where Loom should look for your movies, TV shows, or anime. The folder will be scanned right away."))
                .when(self.can_add_folders,|v|v.child(buttons));
        }
        if self.home.is_empty() {
            return div().flex_1().child(page.child(div().pt(px(96.)).child(div().min_h(px(352.)).flex().flex_col().items_center().justify_center()
                .child(div().size(px(80.)).rounded(px(24.)).border_1().border_color(rgb(BORDER)).bg(rgb(PANEL)).flex().items_center().justify_center().child(crate::shell::icon("folders",36.,ACCENT)))
                .child(div().mt_6().text_size(px(30.)).font_weight(FontWeight::BOLD).child("Build your cinematic library"))
                .child(div().mt_3().max_w(px(512.)).text_center().text_sm().text_color(rgb(MUTED)).child("Add anime, TV shows, or movies and Loom will turn your collection into a Modern home."))
                .when(self.can_add_folders,|c|c.child(div().id("add-home-folder").tab_index(0).mt_7().px_6().py_2().rounded_full().flex().items_center().gap_2().cursor_pointer().bg(rgb(ACCENT)).text_color(gpui::black()).child(crate::shell::icon("folders",16.,0x000000)).child("Add a folder").on_click(cx.listener(|_,_,_,cx|cx.emit(LibraryAction::AddFolder("anime")))))))));
        }
        if !classic && let Some(&i) = self.hero_titles().get(self.hero_index) {
            page = page.child(self.home_hero(&self.items[i], window, cx));
        }
        let inset = self.frame_inset(window);
        let usable = f32::from(window.viewport_size().width - inset*2.) - if classic {192.} else {80.};
        let mut rails = div().px(inset).pt(px(if classic {96.} else {28.})).pb(px(if self.resume_visible() {144.} else {40.}));
        for (row,shelf) in self.home.iter().enumerate() {
            let section = shelf.more;
            let landscape = section == Some(Section::Continue);
            let width = if landscape {280.} else {200.};
            let gap = if classic {24.} else {16.};
            let handle = &self.rail_scrolls[row];
            let count = shelf.indexes.len().min(if classic {10} else {24});
            let extent = count as f32*(width+gap)-gap;
            let max = (extent - usable).max(0.);
            let offset = f32::from(-handle.offset().x).clamp(0.,max);
            let mut header = div().mb_2().flex().items_center().justify_between();
            let heading = div().id(("shelf-title",row)).text_xl().font_weight(FontWeight::SEMIBOLD).child(shelf.name);
            header = if let Some(section) = section { header.child(heading.tab_index(0).cursor_pointer().on_click(cx.listener(move |lib,_,_,cx|lib.change_section(section,cx)))) } else { header.child(heading) };
            let mut controls = div().flex().items_center().gap_1();
            if classic && let Some(section) = section {
                controls = controls.child(button(("all",row),false,false).child("See All").on_click(cx.listener(move |lib,_,_,cx|lib.change_section(section,cx))));
            }
            for (direction,disabled) in [(-1.,offset<=1.),(1.,offset>=max-1.)] {
                if max <= 1. { break; }
                let arrow = crate::ui::frosted(div(),12.,crate::ui::FULL_ROUND,theme::control_veil(),None).id(("rail-arrow",row*2+usize::from(direction>0.))).size(px(36.)).flex().items_center().justify_center()
                    .child(glyph(if direction<0. {Icon::ChevronLeft} else {Icon::ChevronRight},TEXT,16.));
                controls = controls.child(if disabled {arrow.opacity(0.3)} else {
                    arrow.tab_index(0).cursor_pointer().hover(|s|s.bg(theme::active_bg())).focus(|s|s.border_2().border_color(theme::accent()))
                        .tooltip(crate::shell::hint(if direction<0. {"Scroll left"} else {"Scroll right"}))
                        .on_click(cx.listener(move |lib,_,_,cx| lib.scroll_rail(row, direction, cx)))
                });
            }
            let mut cards = crate::ui::horizontal_rail(div().id(("rail",row)), handle).w_full().flex().gap(px(gap)).pb_2()
                .on_scroll_wheel(cx.listener(|lib,_,_,cx|{lib.rail_animation=None;cx.notify();}))
                .on_mouse_down(gpui::MouseButton::Left,cx.listener(move |lib,ev:&gpui::MouseDownEvent,_,_| {
                    lib.rail_animation = None;lib.rail_drag = Some((row,ev.position.x,lib.rail_scrolls[row].offset().x,false));
                }))
                .on_mouse_move(cx.listener(move |lib,ev:&gpui::MouseMoveEvent,_,cx| {
                    if let Some((index,start,origin,dragged)) = &mut lib.rail_drag
                        && *index==row && ev.dragging() {
                        let delta = ev.position.x-*start;
                        if delta.abs()>px(6.) || *dragged {
                            *dragged = true;
                            let handle = &lib.rail_scrolls[row];
                            handle.set_offset(point((*origin+delta).clamp(-handle.max_offset().width,px(0.)),px(0.)));
                            cx.notify();
                        }
                    }
                }));
            for (place,&i) in shelf.indexes.iter().take(count).enumerate() {
                let item = &self.items[i];
                let id = item.id.clone();
                cards = cards.child(self.browse_card(item,row*24+place,width,if landscape {157.5} else {300.},cx)
                    .on_click(cx.listener(move |lib,ev:&gpui::ClickEvent,w,cx| {
                        if ev.is_keyboard() || !lib.rail_drag.take().is_some_and(|(_,_,_,dragged)|dragged) {
                            lib.open_title(id.clone(),w,cx);
                        }
                    })));
            }
            rails = rails.child(div().mb_10().child(header.child(controls)).child(cards));
        }
        div().flex_1().min_h_0().flex().flex_col().child(page.child(rails))
    }

    fn scroll_rail(&mut self,row:usize,direction:f32,cx:&mut Context<Self>) {
        let handle = self.rail_scrolls[row].clone();
        let start = handle.offset().x;
        let distance = (handle.bounds().size.width*0.8).max(px(240.));
        let end = (start + distance * -direction).clamp(-handle.max_offset().width,px(0.));
        if self.reduced_motion {
            handle.set_offset(point(end,px(0.))); cx.notify(); return;
        }
        self.rail_animation = Some(cx.spawn(async move |view,cx| {
            let began = Instant::now();
            loop {
                let t = (began.elapsed().as_secs_f32()/0.28).min(1.);
                handle.set_offset(point(start + (end-start)*(1.-(1.-t).powi(3)),px(0.)));
                if view.update(cx,|_,cx|cx.notify()).is_err() || t>=1. {break;}
                cx.background_executor().timer(Duration::from_millis(8)).await;
            }
        }));
    }

    fn content_chip(label:&str)->Div {
        // ContentRatingBadge / MediaTechnicalBadges: rounded-md, backdrop-blur-[12px].
        div().relative().rounded_md().border_1().border_color(theme::muted()).bg(theme::control_veil())
            .child(crate::ui::backdrop_blur(12., px(6.)))
            .px_1().text_size(px(11.)).line_height(px(16.)).child(label.to_owned())
    }

    fn rating(&self,item:&Title,hero:bool)->Option<Div> {
        let imdb = item.imdb_rating.filter(|v| self.provider_badges && *v>0. && *v<=10.);
        let value = imdb.or(item.rating.filter(|v| *v>0. && *v<=10.))?;
        let mut chip = div().flex().items_center().gap_1().font_weight(FontWeight::SEMIBOLD);
        chip = if hero { chip.text_sm().text_color(theme::text()) } else {
            chip.absolute().right_2().top_2().h(px(28.)).px_2().rounded_full().bg(gpui::black().opacity(0.78)).text_size(px(11.)).text_color(gpui::rgb(RATING_GOLD))
        };
        if imdb.is_some() && let Some(logo) = &self.imdb_mark {
            chip = chip.child(img(logo.clone()).w(px(if hero {40.} else {28.})).h(px(if hero {20.} else {14.})));
        } else { chip = chip.child("★"); }
        Some(chip.child(format!("{value:.1}")))
    }

    fn hover_fraction(&self,key:usize) -> f32 {
        let Some(&(hovered,from,since))=self.hover_motion.get(&key) else {return 0.;};
        let target = if hovered {1.} else {0.};
        let t = if self.reduced_motion {1.} else {(since.elapsed().as_secs_f32()/0.2).min(1.)};
        from+(target-from)*gpui::ease_in_out(t)
    }

    fn artwork_frame(&self,i:usize,art:Art,radius:f32,hover:f32,cx:&Context<Self>)->Div {
        let item = &self.items[i];
        let entry = self.cache(art).get(&item.id);
        let fallback = art == Art::Landscape && entry.is_some_and(|e|e.ready && e.image.is_none());
        let entry = if fallback {self.posters.get(&item.id)} else {entry};
        let mut frame = div().relative().size_full().overflow_hidden().rounded(px(radius)).bg(theme::surface())
            .child(self.art_interest(Some(i),match (art,fallback) {
                (Art::Still,_) => &[Art::Still],
                (Art::Landscape,true) => &[Art::Landscape,Art::Poster],
                (Art::Landscape,false) => &[Art::Landscape],
                _ => &[Art::Poster],
            },cx));
        if let Some(image) = entry.and_then(|e|e.image.as_ref()) {
            let src = img(image.clone()).absolute().left(relative(-0.025*hover)).top(relative(-0.025*hover))
                .w(relative(1.+0.05*hover)).h(relative(1.+0.05*hover))
                .rounded(px(radius)).when(art == Art::Still,|img|img.rounded_l(px(24.))).object_fit(ObjectFit::Cover);
            if self.reduced_motion {frame = frame.child(src);}
            else {frame = frame.child(src.with_animation(("art-fade",image.id.0),Animation::new(Duration::from_millis(150)),|img,t|img.opacity(t)));}
        } else if entry.is_some_and(|e|e.ready) {
            frame = frame.child(div().absolute().inset_0().flex().flex_col().items_center().justify_center().px_3().gap_2().text_center().text_xs().text_color(theme::muted()).child(crate::shell::icon("tv",32.,MUTED)).child(div().line_clamp(4).child(item.title.clone())));
        } else if entry.is_some() {
            frame = frame.child(self.shimmer());
        }
        frame
    }

    pub(super) fn shimmer(&self)->Div {
        let static_motion = self.reduced_motion;
        div().relative().size_full().overflow_hidden().bg(theme::surface()).child(canvas(|_,_,_|(),move |bounds,_,w,_| {
            if static_motion || !bounds.intersects(&w.content_mask().bounds) {return;}
            static START: std::sync::OnceLock<Instant> = std::sync::OnceLock::new();
            let t = (START.get_or_init(Instant::now).elapsed().as_secs_f32()/1.5).fract();
            let left = bounds.origin.x + bounds.size.width*(2.*t-0.5);
            let half = bounds.size.width*0.25;
            for (x,a,b) in [(left-half,0.,0.09),(left,0.09,0.)] {
                let stripe = gpui::Bounds::new(point(x,bounds.origin.y),gpui::size(half,bounds.size.height));
                w.paint_quad(gpui::fill(stripe,linear_gradient(90.,linear_color_stop(theme::text(),0.).opacity(a),linear_color_stop(theme::text(),1.).opacity(b))));
            }
            w.request_animation_frame();
        }).absolute().inset_0())
    }

    pub(super) fn browse_card(&self,item:&Title,key:usize,width:f32,height:f32,cx:&Context<Self>)->Stateful<Div> {
        let i = self.ids[&item.id];
        let landscape = width>height;
        let radius = if landscape || !crate::appearance::classic() {16.} else {8.};
        let hover = self.hover_fraction(key);
        let mut art = self.artwork_frame(i,if landscape {Art::Landscape} else {Art::Poster},radius,hover,cx);
        let state = self.watch[i];
        if landscape {
            let file = &self.items[state.latest_file.unwrap_or(i)];
            art = art.child(div().absolute().inset_0().rounded(px(radius)).bg(linear_gradient(0.,linear_color_stop(gpui::black(),0.).opacity(0.86),linear_color_stop(gpui::black(),0.65).opacity(0.))))
                .child(div().absolute().bottom_4().left_3().right_3().truncate().font_weight(FontWeight::SEMIBOLD).child(item.title.clone()))
                .child(Self::media_progress(file,4.));
        }
        let mut overlay = div().absolute().inset_0().rounded(px(radius)).flex().items_center().justify_center().opacity(hover);
        if !landscape { overlay = overlay.bg(gpui::black().opacity(0.4)); }
        art = art.child(overlay.child(div().h(px(36.)).px(px(14.)).rounded_full().flex().items_center().gap(px(6.)).bg(theme::text()).text_color(gpui::black()).font_weight(FontWeight::SEMIBOLD).child(play_mark(14.,gpui::black())).child("Play")));
        art = art.children(self.rating(item,false));
        if !landscape {
            let id = item.id.clone();
            art = art.child(div().id(("watched",key)).tab_index(0).absolute().top_2().left_2().size(px(28.)).rounded_full()
                .bg(if state.watched {theme::accent()} else {gpui::black().opacity(0.72).into()})
                .flex().items_center().justify_center().hover(|s|s.opacity(0.85)).focus(|s|s.border_2().border_color(theme::accent()))
                .tooltip(crate::shell::hint(if state.watched {"Mark unwatched"} else {"Mark watched"}))
                .child(crate::shell::icon("watched",16.,TEXT)).on_click(cx.listener(move |lib,_,_,cx| {cx.stop_propagation();lib.set_title_watched(&id,!state.watched,cx);})));
            if !state.watched && let Some(label) = &item.new_badge {
                art = art.child(div().absolute().bottom_0().left_0().right_0().flex().justify_center()
                    .child(div().px_3().py_1().rounded_t_md().bg(gpui::rgb(NEW_BADGE_RED)).text_color(theme::text()).text_xs().font_weight(FontWeight::SEMIBOLD).child(label.clone())));
            }
        }
        if !self.reduced_motion && self.hover_motion.get(&key).is_some_and(|(_,_,t)|t.elapsed()<Duration::from_millis(200)) {
            art = art.child(canvas(|_,_,_|(),|_,_,w,_|w.request_animation_frame()).absolute().inset_0());
        }
        let mut card = div().id(("poster-card",key)).group("media-card").tab_index(0).w(px(width)).flex_shrink_0().rounded(px(radius)).cursor_pointer()
            .focus(|s|s.border_1().border_color(theme::accent())).active(|s|s.opacity(0.9))
            .on_hover(cx.listener(move |lib,hovered,_,cx| {
                let from = lib.hover_fraction(key);
                lib.hover_motion.retain(|_,(entered,_,since)| *entered || since.elapsed()<Duration::from_millis(200));
                lib.hover_motion.insert(key,(*hovered,from,Instant::now())); cx.notify();
            })).child(div().w_full().h(px(height)).child(art));
        if !landscape {
            let meta = self.captions[i].clone();
            card = card.child(div().mt_2().text_sm().line_height(px(17.5)).line_clamp(2).font_weight(FontWeight::SEMIBOLD).child(item.title.clone()))
                .child(div().mt(px(6.)).flex().items_center().gap(px(6.)).text_xs().text_color(theme::muted()).child(meta).children(item.content_rating.as_deref().map(Self::content_chip)));
        }
        card
    }

    fn media_progress(file:&Title,height:f32)->Div {
        let fraction = file.duration.filter(|v|*v>0.).map_or(0.,|d|(file.watch_position.unwrap_or(file.resume)/d).clamp(0.,1.));
        div().absolute().bottom_0().left_0().right_0().h(px(height)).bg(theme::control_veil()).child(div().h_full().w(relative(fraction as f32)).bg(theme::accent_alpha(if height>4. {0.6} else {1.})))
    }

    pub(super) fn resume_visible(&self)->bool {
        let Some((_,i,next)) = self.resume_candidate else {return false;};
        let file = &self.items[i];
        let key = format!("{}:{}",if next {"next"} else {"resume"},file.id);
        self.dismissed.get(&key).is_none_or(|(position,updated)| file.progress_updated_at.unwrap_or_default()>*updated && file.watch_position.unwrap_or(file.resume)>position+1.)
    }

    pub(super) fn resume_bar(&self,window:&Window,cx:&Context<Self>)->Option<Div> {
        if !self.resume_visible() {return None;}
        let (i,f,next) = self.resume_candidate?;
        let title = &self.items[i]; let file = &self.items[f];
        let inset = self.frame_inset(window);
        let key = format!("{}:{}",if next {"next"} else {"resume"},file.id);
        let id = file.id.clone();
        let thumb = self.artwork_frame(f,Art::Still,0.,0.,cx);
        let series_art = self.landscapes.get(&title.id).and_then(|e|e.image.clone());
        let file_art = self.stills.get(&file.id);
        let fallback = file_art.is_none_or(|e|e.image.is_none());
        let mut bar = crate::ui::frosted(div(),22.,px(24.),gpui::hsla(240./360.,0.08,0.05,0.74),None).id("resume-bar").tab_index(0).w_full().h(px(93.)).overflow_hidden().flex().items_center().gap(px(19.)).pr(px(14.)).cursor_pointer()
            .focus(|s|s.border_2().border_color(theme::accent())).on_click(cx.listener(move |_,_,_,cx|cx.emit(LibraryAction::Play(id.clone()))));
        bar = bar.child(self.art_interest(Some(i),&[Art::Landscape],cx));
        // The real backdrop blur replaces the old 18% series-art wash.
        let subtitle = if file.kind == "episode" {
            let code = format!("S{:02}E{:02}",file.season_number(),file.episode.unwrap_or(0));
            if file.title == title.title {code} else {format!("{code} · {}",file.title)}
        } else { String::new() };
        let position=file.watch_position.unwrap_or(file.resume);
        let updated=file.progress_updated_at.unwrap_or_default();
        bar = bar.child(div().relative().w(px(165.)).h_full().flex_shrink_0().overflow_hidden()
            .child(thumb).when(fallback,|v|v.when_some(series_art,|v,img_src|v.child(img(img_src).absolute().inset_0().size_full().rounded_l(px(24.)).object_fit(ObjectFit::Cover))))
            .child(div().absolute().inset_0().flex().items_center().justify_center().child(play_mark(32.,gpui::white()))))
            .child(div().relative().flex_1().min_w_0().child(div().truncate().text_size(px(21.)).font_weight(FontWeight::SEMIBOLD).child(title.title.clone()))
                .when(!subtitle.is_empty(),|v|v.child(div().mt(px(6.)).truncate().text_base().text_color(theme::muted()).child(subtitle))))
            .child(div().id("dismiss-resume").tab_index(0).size(px(37.)).rounded_lg().flex().items_center().justify_center().text_xl().text_color(theme::muted()).hover(|s|s.bg(theme::surface_3())).tooltip(crate::shell::hint("Hide continue watching")).child("×")
                .on_click(cx.listener(move |lib,_,_,cx|{ cx.stop_propagation();lib.dismissed.insert(key.clone(),(position,updated));cx.emit(ViewerEvent::DismissResume(key.clone(),position,updated));cx.notify();})))
            .when(!next,|v|v.child(Self::media_progress(file,6.)));
        Some(div().absolute().left(inset).right(inset).bottom_4().child(bar))
    }
}

const RATING_GOLD:u32=0xf5c451;
const NEW_BADGE_RED:u32=0xe7000b;

fn play_mark(extent:f32,color:gpui::Hsla)->impl IntoElement {
    canvas(|_,_,_|(),move |b,_,w,_|{
        let at=|x:f32,y:f32|point(b.origin.x+b.size.width*x,b.origin.y+b.size.height*y);
        let mut p=PathBuilder::fill();p.move_to(at(0.19,0.08));p.line_to(at(0.91,0.5));p.line_to(at(0.19,0.92));p.close();
        if let Ok(path)=p.build(){w.paint_path(path,color);}
    }).size(px(extent))
}
