use super::*;

#[derive(Clone, Copy, PartialEq, Eq)]
pub(super) enum Tab {
    Saved,
    Watched,
}

#[derive(Clone, Copy, Default)]
pub(super) struct WatchState {
    pub(super) watched: bool,
    pub(super) partially_watched: bool,
    pub(super) in_progress: bool,
    pub(super) continue_at: Option<f64>,
    pub(super) latest_file: Option<usize>,
}

impl Library {
    pub(super) fn watch_state(&self, item: &Title) -> WatchState {
        self.ids.get(&item.id).and_then(|&i| self.watch.get(i)).copied().unwrap_or_default()
    }

    pub(super) fn index_watch_state(&mut self) {
        self.watch = self.items.iter().map(|item| self.compute_watch_state(item)).collect();
        let mut best = None;
        let mut best_score = (0, 0.);
        for (i,item) in self.items.iter().enumerate() {
            if self.grouped_episode(item) || self.watch[i].watched { continue; }
            let mut consider = |file:usize, next:bool, updated:f64| {
                let score = (if next { 1 } else { 2 }, updated);
                if score > best_score { best = Some((i,file,next)); best_score = score; }
            };
            if item.kind == "movie" && self.watch[i].in_progress && item.available {
                consider(i,false,item.progress_updated_at.unwrap_or_default());
            } else if let Some(seasons) = self.seasons.get(&item.id) {
                let mut last_finished = None;
                for &file in seasons.values().flatten() {
                    let episode = &self.items[file];
                    let at = episode.progress_updated_at.unwrap_or_default();
                    if self.watch[file].in_progress && episode.available { consider(file,false,at); }
                    if self.watch[file].watched && at > 0. && last_finished.is_none_or(|(_,prev)| at > prev) {
                        last_finished = Some((file,at));
                    }
                }
                if let Some((last,at)) = last_finished
                    && let Some(&next) = seasons.values().flatten().skip_while(|&&f| f != last).skip(1)
                        .find(|&&f| self.items[f].available && !self.watch[f].watched) { consider(next,true,at); }
            }
        }
        self.resume_candidate = best;
    }

    fn compute_watch_state(&self, item: &Title) -> WatchState {
        let mut state = title_watch_state(item);
        let Some(seasons) = self.seasons.get(&item.id) else {
            return state;
        };
        let mut all_watched = true;
        let mut latest = None;
        for episode in seasons.values().flatten().map(|&index| &self.items[index]) {
            let episode_state = title_watch_state(episode);
            all_watched &= episode_state.watched;
            state.partially_watched |= episode_state.watched;
            state.in_progress |= episode_state.in_progress;
            if let Some(updated) = episode.progress_updated_at.filter(|at| *at > 0.)
                && latest.is_none_or(|(previous, _)| updated > previous)
            {
                state.latest_file = self.ids.get(&episode.id).copied();
                latest = Some((updated, episode_state.continue_at));
            }
        }
        state.watched |= all_watched && state.partially_watched;
        state.continue_at = if state.watched {
            None
        } else {
            latest.and_then(|(_, at)| at)
        };
        state
    }

    pub(super) fn matches_library_filter(&self, item: &Title) -> bool {
        match self.library_filter {
            Filter::Progress => self.watch_state(item).in_progress,
            Filter::Watched => self.watch_state(item).watched,
            Filter::Unwatched => {
                let state = self.watch_state(item);
                !state.watched && !state.partially_watched && !state.in_progress
            }
            filter => filter.includes(item),
        }
    }

    pub(super) fn set_title_watched(&self, id: &str, enabled: bool, cx: &mut Context<Self>) {
        let Some(item) = self.title(id) else { return };
        let mut targets = self
            .seasons
            .get(id)
            .into_iter()
            .flat_map(|seasons| seasons.values().flatten())
            .map(|&index| &self.items[index])
            .collect::<Vec<_>>();
        if targets.is_empty() || (!enabled && item.watched) {
            targets.push(item);
        }
        let ids = targets.iter().map(|item| item.id.clone()).collect();
        let reset_progress = targets
            .into_iter()
            .filter(|item| !enabled && (item.completed || title_progress_fraction(item) >= 0.9))
            .map(|item| (item.id.clone(), item.duration.unwrap_or_default()))
            .collect();
        cx.emit(LibraryAction::SetWatched {
            ids,
            reset_progress,
            enabled,
        });
    }

    pub(super) fn grouped_episode(&self, item: &Title) -> bool {
        item.kind == "episode"
            && item
                .series_id
                .as_ref()
                .is_some_and(|id| self.ids.contains_key(id))
    }

    pub(super) fn matches_query(&self, index: usize) -> bool {
        self.query
            .split_whitespace()
            .all(|term| self.searchable[index].contains(term))
    }

    pub(super) fn compute_list_counts(&self) -> (usize, usize) {
        let mut saved = 0;
        let mut watched = 0;
        for (index, item) in self
            .items
            .iter()
            .enumerate()
            .filter(|(_, item)| !self.grouped_episode(item))
        {
            saved += usize::from(item.saved || item.favorite);
            watched += usize::from(self.matches_query(index) && self.watch_state(item).watched);
        }
        (saved, watched)
    }

    pub(super) fn current_list_tab(&self) -> Tab {
        self.chosen_list_tab.unwrap_or_else(|| {
            let (saved, watched) = self.list_counts;
            Self::default_list_tab(saved, watched)
        })
    }

    fn default_list_tab(saved: usize, watched: usize) -> Tab {
        if saved == 0 && watched > 0 {
            Tab::Watched
        } else {
            Tab::Saved
        }
    }

    pub(super) fn my_list(&self, window: &mut Window, cx: &mut Context<Self>) -> Div {
        let (saved, watched) = self.list_counts;
        let tab = self
            .chosen_list_tab
            .unwrap_or_else(|| Self::default_list_tab(saved, watched));
        let has_items = saved > 0 || watched > 0;
        let inset = self.frame_inset(window);
        div()
            .flex_1()
            .min_h_0()
            .flex()
            .flex_col()
            .child(
                div()
                    .flex()
                    .items_center()
                    .justify_between()
                    .gap_3()
                    .px(inset)
                    .pt_6()
                    .pb_6()
                    .child(div().text_xl().font_weight(FontWeight::SEMIBOLD).child("My List"))
                    .when(has_items, |header| {
                        header.child(
                            div()
                                .flex()
                                .gap_1()
                                .rounded_lg()
                                .p_1()
                                .bg(rgb(PANEL))
                                .child(Self::list_tab(Tab::Saved, tab, "Saved", saved, cx))
                                .child(Self::list_tab(Tab::Watched, tab, "Watched", watched, cx)),
                        )
                    }),
            )
            .when(!has_items && self.query.is_empty(), |page| {
                page.child(Self::empty_my_list())
            })
            .when(!self.matches.is_empty(), |page| {
                page.child(self.results_view(window, cx))
            })
            .when(
                self.matches.is_empty() && (has_items || !self.query.is_empty()),
                |page| {
                    let message = match tab {
                        Tab::Watched if !self.query.is_empty() => {
                            "No watched titles match your search"
                        }
                        Tab::Watched => "Titles you finish show up here.",
                        Tab::Saved if saved == 0 => {
                            "Nothing saved yet. Use the bookmark button on a title to save it here."
                        }
                        Tab::Saved if self.library_filter == Filter::All => {
                            "No saved titles match your search"
                        }
                        Tab::Saved => "No saved titles match this filter",
                    };
                    page.child(
                        div()
                            .py(px(64.))
                            .px(inset)
                            .text_center()
                            .text_sm()
                            .text_color(rgb(MUTED))
                            .child(message),
                    )
                },
            )
    }

    fn list_tab(
        tab: Tab,
        selected: Tab,
        label: &'static str,
        count: usize,
        cx: &mut Context<Self>,
    ) -> Stateful<Div> {
        let active = selected == tab;
        let select = move |library: &mut Self, cx: &mut Context<Self>| {
            library.chosen_list_tab = Some(tab);
            library.filter(true);
            cx.notify();
        };
        div()
            .id(("my-list-tab", tab as u32))
            .focusable()
            .tab_stop(true)
            .cursor_pointer()
            .flex()
            .items_center()
            .gap_2()
            .h(px(32.))
            .px_3()
            .rounded_lg()
            .font_weight(FontWeight::MEDIUM)
            .bg(if active { rgb(TEXT) } else { gpui::rgba(0) })
            .text_color(rgb(if active { BACKGROUND } else { MUTED }))
            .focus(|style| style.border_1().border_color(rgb(ACCENT)))
            .hover(move |style| style.text_color(rgb(if active { BACKGROUND } else { TEXT })))
            .child(label)
            .child(
                div()
                    .text_size(px(12.))
                    .opacity(0.7)
                    .child(count.to_string()),
            )
            .on_click(cx.listener(move |library, _, _, cx| select(library, cx)))
            .on_key_down(cx.listener(move |library, event: &KeyDownEvent, _, cx| {
                if matches!(event.keystroke.key.as_str(), "enter" | "space") {
                    select(library, cx);
                    cx.stop_propagation();
                }
            }))
    }

    fn empty_my_list() -> Div {
        div()
            .flex_1()
            .flex()
            .flex_col()
            .items_center()
            .justify_center()
            .px_4()
            .pb_8()
            .child(
                div()
                    .size(px(80.))
                    .rounded(px(28.))
                    .bg(rgb(PANEL))
                    .flex()
                    .items_center()
                    .justify_center()
                    .child(crate::shell::icon("list", 36., ACCENT)),
            )
            .child(
                div()
                    .mt_6()
                    .text_2xl()
                    .font_weight(FontWeight::SEMIBOLD)
                    .child("Your list is empty"),
            )
            .child(
                div()
                    .mt_3()
                    .text_center()
                    .text_sm()
                    .text_color(rgb(MUTED))
                    .child("Use the bookmark button on a title to save it here."),
            )
    }
}

fn title_watch_state(item: &Title) -> WatchState {
    let position = item.watch_position.unwrap_or(item.resume);
    let fraction = title_progress_fraction(item);
    let watched = item.watched || item.completed || fraction >= 0.9;
    WatchState {
        latest_file: None,
        watched,
        partially_watched: watched,
        in_progress: !watched && position > 10. && fraction > 0.,
        continue_at: item
            .progress_updated_at
            .filter(|at| *at > 0. && !watched && position > 10.),
    }
}

fn title_progress_fraction(item: &Title) -> f64 {
    let position = item.watch_position.unwrap_or(item.resume);
    item.duration
        .filter(|duration| *duration > 0.)
        .map_or(0., |duration| position / duration)
}
