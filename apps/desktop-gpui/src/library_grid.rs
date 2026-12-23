use super::*;

impl Library {
    pub(super) fn grid_shape(&self, window: &Window) -> (usize, f32) {
        let viewport = f32::from(window.viewport_size().width);
        let rail = if crate::appearance::classic() {192.} else {80.};
        let width = (viewport-rail-2.*f32::from(self.frame_inset(window))).max(1.);
        let (minimum,maximum,gap) = if width < 640. { (104.,150.,14.) } else {(176.,200.,24.)};
        let columns = ((width+gap)/(minimum+gap)).floor().max(1.) as usize;
        (columns, ((width-(columns-1) as f32*gap)/columns as f32).min(maximum))
    }

    pub(super) fn uses_grid(&self) -> bool {
        matches!(self.page, Page::Catalog)
            && !matches!(self.section, Section::Health | Section::Continue)
    }

    pub(super) fn poster_grid(&self, window: &Window, cx: &mut Context<Self>) -> Div {
        let (columns, width) = self.grid_shape(window);
        let focused = self.results_focus.is_focused(window);
        let inset = self.frame_inset(window);
        let compact = width <= 150.;
        let gap = if compact {14.} else {24.};
        let pitch = if compact {250.} else {384.};
        let bar = self.resume_visible();
        let count = self.matches.len().div_ceil(columns);
        div()
            .flex_1()
            .min_h_0()
            .px(inset)
            .track_focus(&self.results_focus)
            .child(
                uniform_list(
                    "catalog-posters",
                    count+usize::from(bar),
                    cx.processor(move |this, range: Range<usize>, _, cx| {
                        range
                            .map(|row| {
                                let mut line = div().flex().gap(px(gap)).h(px(pitch));
                                for pos in
                                    (row * columns)..((row + 1) * columns).min(this.matches.len())
                                {
                                    let item = &this.items[this.matches[pos]];
                                    let id = item.id.clone();
                                    line = line.child(
                                        this.browse_card(item, pos, width, width * 1.5, cx)
                                            .when(focused && pos == this.cursor, |c| {
                                                c.border_1().border_color(rgb(ACCENT))
                                            })
                                            .on_key_down(cx.listener(move |lib,ev:&KeyDownEvent,w,cx|{
                                                if matches!(ev.keystroke.key.as_str(),"left"|"right"|"up"|"down"|"home"|"end") {
                                                    lib.cursor = pos;
                                                    lib.results_focus.focus(w);
                                                    lib.browse_keys(ev,w,cx);
                                                }
                                            }))
                                            .on_click(cx.listener(move |lib, _, w, cx| {
                                                lib.open_title(id.clone(), w, cx)
                                            })),
                                    );
                                }
                                line
                            })
                            .collect()
                    }),
                )
                .size_full()
                .track_scroll(self.catalog_scroll.clone()),
            )
    }

    pub(super) fn empty_category(&self, cx: &mut Context<Self>) -> Option<Div> {
        if !self.query.is_empty() || self.library_filter != Filter::All {
            return None;
        }
        let (kind, icon, title, desc, action) = match self.section {
            Section::Movies => (
                "movies",
                "movie",
                "Add a Movies folder",
                "Choose a folder containing your films. Loom will scan it and build your movie library.",
                "Add Movies Folder",
            ),
            Section::Anime => (
                "anime",
                "folders",
                "Add an Anime folder",
                "Choose a folder containing anime series. Loom will scan episodes and organize them into your anime library.",
                "Add Anime Folder",
            ),
            Section::Series => (
                "tv",
                "tv",
                "Add a TV Shows folder",
                "Choose a folder containing TV series. Loom will scan episodes and organize them into your TV library.",
                "Add TV Shows Folder",
            ),
            _ => return None,
        };
        Some(
            div()
                .flex_1()
                .flex()
                .flex_col()
                .items_center()
                .justify_center()
                .child(
                    div()
                        .size(px(80.))
                        .rounded(px(28.))
                        .flex()
                        .items_center()
                        .justify_center()
                        .bg(rgb(PANEL))
                        .child(crate::shell::icon(icon, 36., ACCENT)),
                )
                .child(
                    div()
                        .mt_6()
                        .text_2xl()
                        .font_weight(FontWeight::SEMIBOLD)
                        .child(title),
                )
                .child(
                    div()
                        .mt_3()
                        .text_center()
                        .max_w(px(420.))
                        .text_sm()
                        .text_color(rgb(MUTED))
                        .child(desc),
                )
                .when(self.can_add_folders, |v| {
                    v.child(
                        button("add-category", false, true)
                            .mt_8()
                            .h(px(48.))
                            .px_5()
                            .child(action)
                            .on_click(cx.listener(move |_, _, _, cx| {
                                cx.emit(LibraryAction::AddFolder(kind))
                            })),
                    )
                }),
        )
    }
}

#[derive(Clone, Copy, PartialEq)]
pub(super) enum Filter {
    All,
    Progress,
    Unwatched,
    Watched,
    List,
    Favorites,
    Metadata,
    Artwork,
}
impl Filter {
    pub(super) const OPTIONS: [(Self, &'static str); 8] = [
        (Self::All, "All"),
        (Self::Progress, "In Progress"),
        (Self::Unwatched, "Unwatched"),
        (Self::Watched, "Watched"),
        (Self::List, "My List"),
        (Self::Favorites, "Favorites"),
        (Self::Metadata, "Missing Metadata"),
        (Self::Artwork, "Missing Artwork"),
    ];
    pub(super) fn includes(self, t: &Title) -> bool {
        let watched = t.watched || t.completed || t.progress() >= 0.9;
        match self {
            Self::All => true,
            Self::Progress => t.resume > 0. && !watched,
            Self::Unwatched => !watched && t.resume <= 0.,
            Self::Watched => watched,
            Self::List => t.saved || t.favorite,
            Self::Favorites => t.favorite,
            Self::Metadata => {
                t.summary.as_deref().is_none_or(|s| s.trim().is_empty())
                    && t.genres.is_empty()
                    && t.rating.unwrap_or_default() <= 0.
            }
            Self::Artwork => t.has_artwork == Some(false),
        }
    }
}
