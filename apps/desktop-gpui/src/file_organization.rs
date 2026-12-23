use crate::ui::ScrollAxisExt as _;
use gpui::{
    Context, Div, EventEmitter, FontWeight, IntoElement, KeyDownEvent, Render, SharedString,
    Stateful, Window, div, prelude::*, px,
};
use serde::{Deserialize, Serialize};
use std::collections::{BTreeSet, HashMap};

use crate::{
    settings::{self, SettingsFrame, Tab},
    theme,
};

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct OrganizationPreview {
    may_remove_empty_folders: Option<bool>,
    entries: Vec<ProposedChange>,
    skipped: Vec<SkippedFile>,
    imports: Vec<RecordedImport>,
    batches: Vec<RecordedBatch>,
    total_entries: usize,
    total_skipped: usize,
    #[serde(default)]
    more_imports: bool,
    #[serde(default)]
    more_batches: bool,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct HistoryPage {
    imports: Option<Vec<RecordedImport>>,
    more_imports: Option<bool>,
    batches: Option<Vec<RecordedBatch>>,
    more_batches: Option<bool>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ProposedChange {
    id: String,
    title: String,
    label: String,
    kind: Option<String>,
    from: String,
    to: String,
    sidecar_count: usize,
    sidecars: Vec<CompanionChange>,
    verification: Option<String>,
    verification_note: Option<String>,
}

#[derive(Deserialize)]
struct CompanionChange {
    from: String,
    to: String,
}

#[derive(Deserialize)]
struct SkippedFile {
    title: String,
    file: String,
    reason: String,
}

#[derive(Deserialize)]
struct RecordedImport {
    id: String,
    title: String,
    removed: bool,
}

#[derive(Deserialize)]
struct RecordedBatch {
    id: String,
    title: String,
    undone: bool,
    operations: usize,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct OriginalPreview {
    id: String,
    revision: String,
    can_apply: bool,
    title: String,
    entries: Vec<OriginalChange>,
    issues: Vec<OriginalIssue>,
    already_original: usize,
    held_entries: usize,
    total_entries: usize,
    #[serde(default)]
    recorded_files: Vec<RecordedFile>,
}

#[derive(Deserialize)]
struct RecordedFile {
    current: String,
    original: String,
    role: String,
}

#[derive(Deserialize)]
struct OriginalChange {
    from: String,
    to: String,
    role: String,
}

#[derive(Deserialize)]
struct OriginalIssue {
    file: String,
    reason: String,
}

pub(crate) enum OrganizationAction {
    Refresh,
    History { kind: &'static str, offset: usize },
    Original(String),
    Batch(String),
    Execute(OrganizationCommand),
}

#[derive(Clone, Serialize)]
#[serde(tag = "operation", rename_all = "lowercase")]
pub(crate) enum OrganizationCommand {
    Apply { ids: Vec<String> },
    Restore { id: String, revision: String },
    Undo { id: String, revision: String },
}

impl OrganizationCommand {
    const fn label(&self) -> &'static str {
        match self {
            Self::Apply { .. } => "Rename",
            Self::Restore { .. } => "Restore original",
            Self::Undo { .. } => "Undo rename batch",
        }
    }
}

#[derive(Clone, Copy, PartialEq)]
enum Section {
    Overview,
    Renames,
    History,
    Originals,
}

pub(crate) struct FileOrganization {
    section: Section,
    show_skipped: bool,
    show_unavailable: bool,
    plan: Option<OrganizationPreview>,
    groups: Vec<Vec<usize>>,
    original: Option<OriginalPreview>,
    reviewing_batch: bool,
    selected: BTreeSet<String>,
    confirmation: Option<OrganizationCommand>,
    loading: bool,
    notice: Option<String>,
    result: Option<String>,
}

impl EventEmitter<OrganizationAction> for FileOrganization {}

impl FileOrganization {
    pub(crate) fn new(_: &mut Context<Self>) -> Self {
        Self {
            section: Section::Overview,
            show_skipped: false,
            show_unavailable: false,
            plan: None,
            groups: Vec::new(),
            original: None,
            reviewing_batch: false,
            selected: BTreeSet::new(),
            confirmation: None,
            loading: false,
            notice: None,
            result: None,
        }
    }

    pub(crate) fn activate(&mut self, cx: &mut Context<Self>) {
        self.groups.clear();
        self.plan = None;
        self.original = None;
        self.reviewing_batch = false;
        self.selected.clear();
        self.show_skipped = false;
        self.confirmation = None;
        self.result = None;
        self.notice = None;
        self.loading = true;
        cx.emit(OrganizationAction::Refresh);
        cx.notify();
    }

    pub(crate) fn set_preview(&mut self, preview: OrganizationPreview, cx: &mut Context<Self>) {
        self.selected = preview
            .entries
            .iter()
            .filter(|entry| {
                entry.sidecars.len() == entry.sidecar_count
                    && matches!(entry.verification.as_deref(), None | Some("confirmed"))
            })
            .map(|entry| entry.id.clone())
            .collect();
        let mut titles = HashMap::new();
        self.groups.clear();
        for (index, entry) in preview.entries.iter().enumerate() {
            let group = *titles.entry(entry.title.as_str()).or_insert_with(|| {
                self.groups.push(Vec::new());
                self.groups.len() - 1
            });
            self.groups[group].push(index);
        }
        self.plan = Some(preview);
        self.loading = false;
        cx.notify();
    }

    pub(crate) fn append_history(&mut self, page: HistoryPage, cx: &mut Context<Self>) {
        if let Some(plan) = self.plan.as_mut() {
            if let Some(records) = page.imports {
                for record in records {
                    if !plan.imports.iter().any(|known| known.id == record.id) {
                        plan.imports.push(record);
                    }
                }
                plan.more_imports = page.more_imports.unwrap_or(false);
            }
            if let Some(records) = page.batches {
                for record in records {
                    if !plan.batches.iter().any(|known| known.id == record.id) {
                        plan.batches.push(record);
                    }
                }
                plan.more_batches = page.more_batches.unwrap_or(false);
            }
        }
        self.loading = false;
        cx.notify();
    }

    fn load_history(&mut self, kind: &'static str, offset: usize, cx: &mut Context<Self>) {
        self.loading = true;
        self.notice = None;
        cx.emit(OrganizationAction::History { kind, offset });
        cx.notify();
    }

    pub(crate) fn set_original(&mut self, preview: OriginalPreview, cx: &mut Context<Self>) {
        self.original = Some(preview);
        self.loading = false;
        cx.notify();
    }

    pub(crate) fn set_error(&mut self, error: String, cx: &mut Context<Self>) {
        self.groups.clear();
        self.plan = None;
        self.original = None;
        self.confirmation = None;
        self.result = None;
        self.notice = Some(error);
        self.loading = false;
        cx.notify();
    }

    pub(crate) fn complete(&mut self, message: String, cx: &mut Context<Self>) {
        self.activate(cx);
        self.result = Some(message);
    }

    fn open_record(&mut self, id: String, batch: bool, cx: &mut Context<Self>) {
        self.notice = None;
        self.loading = true;
        self.reviewing_batch = batch;
        cx.emit(if batch {
            OrganizationAction::Batch(id)
        } else {
            OrganizationAction::Original(id)
        });
        cx.notify();
    }

    fn toggle_entry(&mut self, id: String, cx: &mut Context<Self>) {
        if !self.selected.remove(&id) {
            self.selected.insert(id);
        }
        cx.notify();
    }

    fn confirm(&mut self, cx: &mut Context<Self>) {
        if let Some(command) = self.confirmation.take() {
            self.loading = true;
            self.result = None;
            cx.emit(OrganizationAction::Execute(command));
            cx.notify();
        }
    }

    fn button(
        id: impl Into<gpui::ElementId>,
        label: impl Into<SharedString>,
        enabled: bool,
        cx: &mut Context<Self>,
        action: impl Fn(&mut Self, &mut Context<Self>) + Clone + 'static,
    ) -> Stateful<Div> {
        settings::control(id, label, false)
            .when(!enabled, |v| {
                v.opacity(0.5).cursor_default().tab_stop(false)
            })
            .when(enabled, |v| {
                v.on_click(cx.listener(move |this, _, _, cx| action(this, cx)))
            })
    }

    pub(crate) fn can_close(&self) -> bool {
        !self.loading
    }
    pub(crate) fn show_section(&mut self, title: &str, cx: &mut Context<Self>) {
        self.section = match title {
            "Rename files after sync" => Section::Renames,
            "Rename history" => Section::History,
            "Original file names" => Section::Originals,
            _ => Section::Overview,
        };
        cx.notify();
    }
    fn heading(label: impl Into<SharedString>) -> Div {
        div()
            .text_sm()
            .font_weight(FontWeight::MEDIUM)
            .child(label.into())
    }
    fn card() -> Div {
        settings::card().p_4().gap_2()
    }

    fn path(label: &'static str, path: &str) -> Div {
        div()
            .flex()
            .gap_2()
            .text_size(px(13.))
            .child(
                div()
                    .w(px(76.))
                    .flex_shrink_0()
                    .text_color(settings::muted_ink())
                    .child(label),
            )
            .child(div().min_w_0().child(path.to_owned()))
    }

    fn plan(&self, plan: &OrganizationPreview, cx: &mut Context<Self>) -> Div {
        let back = Self::button(
            "close-organizer-section",
            "Close",
            !self.loading,
            cx,
            |this, cx| {
                this.section = Section::Overview;
                cx.notify();
            },
        );
        let page = div().flex().flex_col().gap_3();
        match self.section {
            Section::Overview => {
                let pending = plan.total_entries;
                let summary = match pending {
                    0 if plan.total_skipped > 0 => "Some files need review.".to_owned(),
                    0 => "Everything is organized.".to_owned(),
                    1 => "1 change is ready to review.".to_owned(),
                    n => format!("{n} changes are ready to review."),
                };
                let sections = [
                    (
                        Section::Renames,
                        "Rename files after sync",
                        summary,
                        "Review renames",
                    ),
                    (
                        Section::History,
                        "Rename history",
                        plan.batches
                            .first()
                            .map(|batch| batch.title.clone())
                            .unwrap_or_else(|| "No recorded renames.".into()),
                        "View history",
                    ),
                    (
                        Section::Originals,
                        "Original file names",
                        "Restore the names and locations files had when LoomTV first saw them."
                            .into(),
                        "View records",
                    ),
                ];
                page.children(sections.into_iter().enumerate().map(
                    |(index, (section, title, description, action))| {
                        Self::card().child(
                            div()
                                .flex()
                                .items_center()
                                .justify_between()
                                .gap_3()
                                .child(
                                    div().flex_1().child(Self::heading(title)).child(
                                        div()
                                            .text_sm()
                                            .text_color(settings::muted_ink())
                                            .child(description),
                                    ),
                                )
                                .child(Self::button(
                                    ("open-organizer-section", index),
                                    action,
                                    !self.loading,
                                    cx,
                                    move |this, cx| {
                                        this.section = section;
                                        cx.notify();
                                    },
                                )),
                        )
                    },
                ))
            }
            Section::Renames => {
                let count = self.selected.len();
                let mut list = page;
                if plan.entries.is_empty() {
                    list = list.child("Every matched file already has its Loom name, or needs a closer look first.");
                } else {
                    list = list
                        .child("Untick anything that looks wrong. Only ticked items are renamed.")
                        .child(
                            div()
                                .flex()
                                .gap_2()
                                .child(Self::button(
                                    "select-all-renames",
                                    "Select all",
                                    !self.loading,
                                    cx,
                                    |this, cx| {
                                        if let Some(plan) = &this.plan {
                                            this.selected = plan
                                                .entries
                                                .iter()
                                                .filter(|entry| {
                                                    entry.sidecars.len() == entry.sidecar_count
                                                })
                                                .map(|entry| entry.id.clone())
                                                .collect();
                                        }
                                        cx.notify();
                                    },
                                ))
                                .child(Self::button(
                                    "select-no-renames",
                                    "Select none",
                                    !self.loading,
                                    cx,
                                    |this, cx| {
                                        this.selected.clear();
                                        cx.notify();
                                    },
                                )),
                        );
                }
                list.when(plan.entries.len() < plan.total_entries, |view| {
                    view.child("Showing the first 120 changes.")
                })
                .children(
                    self.groups
                        .iter()
                        .enumerate()
                        .map(|(group, indices)| self.rename_group(plan, group, indices, cx)),
                )
                .when(plan.total_skipped > 0, |view| {
                    view.child(Self::button(
                        "show-skipped",
                        format!(
                            "{} skipped files ({})",
                            if self.show_skipped { "Hide" } else { "Show" },
                            plan.total_skipped
                        ),
                        !self.loading,
                        cx,
                        |this, cx| {
                            this.show_skipped = !this.show_skipped;
                            cx.notify();
                        },
                    ))
                    .when(self.show_skipped, |view| {
                        view.children(plan.skipped.iter().map(|entry| {
                            Self::card()
                                .child(entry.title.clone())
                                .when(!entry.file.is_empty(), |card| {
                                    card.child(Self::path("File", &entry.file))
                                })
                                .child(entry.reason.clone())
                        }))
                        .when(plan.skipped.len() < plan.total_skipped, |view| {
                            view.child("Showing the first 120 skipped files.")
                        })
                    })
                })
                .child(
                    div()
                        .flex()
                        .items_center()
                        .justify_between()
                        .child(format!("{count} of {} selected", plan.entries.len()))
                        .child(div().flex().gap_2().child(back).child(Self::button(
                            "review-file-changes",
                            format!("Rename {count}"),
                            count > 0 && !self.loading,
                            cx,
                            |this, cx| {
                                this.confirmation = Some(OrganizationCommand::Apply {
                                    ids: this.selected.iter().cloned().collect(),
                                });
                                cx.notify();
                            },
                        ))),
                )
            }
            Section::History => page
                .child(Self::heading("Rename history"))
                .when(plan.batches.is_empty(), |view| {
                    view.child("No recorded renames.")
                })
                .children(plan.batches.iter().enumerate().map(|(index, batch)| {
                    let id = batch.id.clone();
                    Self::card().child(
                        div()
                            .flex()
                            .items_center()
                            .justify_between()
                            .gap_3()
                            .child(div().flex_1().child(batch.title.clone()).child(
                                div().text_xs().text_color(settings::muted_ink()).child(
                                    if batch.undone {
                                        "Undone".to_owned()
                                    } else {
                                        format!("{} changes", batch.operations)
                                    },
                                ),
                            ))
                            .child(Self::button(
                                ("rename-batch", index),
                                "View record",
                                !self.loading,
                                cx,
                                move |this, cx| this.open_record(id.clone(), true, cx),
                            )),
                    )
                }))
                .when(plan.more_batches, |view| {
                    let offset = plan.batches.len();
                    view.child(Self::button(
                        "older-renames",
                        "Load older renames",
                        !self.loading,
                        cx,
                        move |this, cx| this.load_history("batches", offset, cx),
                    ))
                })
                .child(back),
            Section::Originals => page
                .child(Self::heading("Original file names"))
                .child(
                    div().flex().gap_2().children(
                        [(false, "Available"), (true, "Unavailable")]
                            .into_iter()
                            .enumerate()
                            .map(|(i, (unavailable, label))| {
                                Self::button(
                                    ("original-filter", i),
                                    label,
                                    !self.loading && self.show_unavailable != unavailable,
                                    cx,
                                    move |this, cx| {
                                        this.show_unavailable = unavailable;
                                        cx.notify();
                                    },
                                )
                            }),
                    ),
                )
                .when(
                    !plan
                        .imports
                        .iter()
                        .any(|rec| rec.removed == self.show_unavailable),
                    |view| {
                        view.child(if self.show_unavailable {
                            "No unavailable records on this page."
                        } else {
                            "No available records on this page."
                        })
                    },
                )
                .children(
                    plan.imports
                        .iter()
                        .enumerate()
                        .filter(|(_, rec)| rec.removed == self.show_unavailable)
                        .map(|(index, rec)| {
                            let id = rec.id.clone();
                            Self::card().child(
                                div()
                                    .flex()
                                    .items_center()
                                    .justify_between()
                                    .gap_3()
                                    .child(rec.title.clone())
                                    .child(Self::button(
                                        ("original-import", index),
                                        if rec.removed {
                                            "View history"
                                        } else {
                                            "Review"
                                        },
                                        !self.loading,
                                        cx,
                                        move |this, cx| this.open_record(id.clone(), false, cx),
                                    )),
                            )
                        }),
                )
                .when(plan.more_imports, |view| {
                    let offset = plan.imports.len();
                    view.child(Self::button(
                        "older-originals",
                        "Load older records",
                        !self.loading,
                        cx,
                        move |this, cx| this.load_history("imports", offset, cx),
                    ))
                })
                .child(back),
        }
    }

    fn rename_group(
        &self,
        plan: &OrganizationPreview,
        group: usize,
        indices: &[usize],
        cx: &mut Context<Self>,
    ) -> Div {
        let first = &plan.entries[indices[0]];
        let eligible = |e: &ProposedChange| e.sidecars.len() == e.sidecar_count;
        let all_selected = indices
            .iter()
            .map(|i| &plan.entries[*i])
            .filter(|e| eligible(e))
            .all(|e| self.selected.contains(&e.id));
        let enabled = indices.iter().any(|i| eligible(&plan.entries[*i])) && !self.loading;
        let header = div()
            .id(("rename-group", group))
            .h(px(40.))
            .flex()
            .items_center()
            .gap(px(10.))
            .px_3()
            .bg(settings::control_bg())
            .child(checkmark(all_selected && enabled))
            .child(
                div()
                    .flex_1()
                    .truncate()
                    .text_sm()
                    .font_weight(FontWeight::MEDIUM)
                    .child(first.title.clone()),
            )
            .child(settings::badge(indices.len().to_string()))
            .when(enabled, |v| {
                v.tab_index(0)
                    .cursor_pointer()
                    .focus(|s| s.bg(settings::edge()))
                    .on_click(cx.listener(move |this, _, _, cx| {
                        let Some(plan) = &this.plan else { return };
                        for &i in &this.groups[group] {
                            let entry = &plan.entries[i];
                            if eligible(entry) {
                                if all_selected {
                                    this.selected.remove(&entry.id);
                                } else {
                                    this.selected.insert(entry.id.clone());
                                }
                            }
                        }
                        cx.notify();
                    }))
            });
        settings::card()
            .rounded(px(8.))
            .child(header)
            .children(indices.iter().map(|&i| {
                let e = &plan.entries[i];
                let complete = eligible(e);
                let selected = self.selected.contains(&e.id);
                let mut names = div()
                    .flex_1()
                    .min_w_0()
                    .flex()
                    .flex_col()
                    .gap(px(2.))
                    .text_xs()
                    .child(
                        div()
                            .text_size(px(11.))
                            .text_color(settings::muted_ink())
                            .child(e.label.clone()),
                    )
                    .child(
                        div()
                            .text_color(settings::muted_ink())
                            .child(e.from.clone()),
                    )
                    .child(format!("→ {}", e.to));
                for sidecar in &e.sidecars {
                    names = names
                        .child(Self::path("Companion", &sidecar.from))
                        .child(Self::path("Proposed", &sidecar.to));
                }
                if !complete {
                    names = names.child(format!(
                        "{} companion files are outside this preview.",
                        e.sidecar_count.saturating_sub(e.sidecars.len())
                    ));
                }
                if let Some(note) = &e.verification_note {
                    names = names.child(
                        div()
                            .text_xs()
                            .text_color(if e.verification.as_deref() == Some("conflict") {
                                theme::error()
                            } else {
                                settings::muted_ink()
                            })
                            .child(note.clone()),
                    );
                }
                div()
                    .id(("select-change", i))
                    .px_3()
                    .py(px(10.))
                    .border_t_1()
                    .border_color(settings::edge())
                    .flex()
                    .gap(px(10.))
                    .child(checkmark(selected))
                    .child(names)
                    .when(complete && !self.loading, |v| {
                        v.tab_index(0)
                            .cursor_pointer()
                            .hover(|v| v.bg(settings::edge()))
                            .focus(|v| v.bg(settings::edge()))
                            .on_click(cx.listener(move |this, _, _, cx| {
                                if let Some(e) = this.plan.as_ref().and_then(|p| p.entries.get(i)) {
                                    this.toggle_entry(e.id.clone(), cx);
                                }
                            }))
                    })
            }))
    }

    fn original(&self, record: &OriginalPreview, cx: &mut Context<Self>) -> Div {
        div()
            .flex()
            .flex_col()
            .gap_3()
            .child(Self::button(
                "back-org-preview",
                "Close",
                !self.loading,
                cx,
                |this, cx| {
                    this.original = None;
                    this.notice = None;
                    cx.notify();
                },
            ))
            .child(Self::heading(if self.reviewing_batch { "Rename record" } else { "Original file names" }))
            .child(record.title.clone())
            .children(record.recorded_files.iter().map(|file| Self::card()
                .child(match file.role.as_str() { "video" => "Video", "folder" => "Folder", _ => "Subtitle or artwork" })
                .child(Self::path("Original", &file.original)).child(Self::path("Now", &file.current))))
            .when(!self.reviewing_batch, |view| {
                view.child(format!(
                    "{} files are at their original locations.",
                    record.already_original
                ))
            })
            .when(record.held_entries > 0, |view| {
                view.child(format!(
                    "{} items are in cleanup storage.",
                    record.held_entries
                ))
            })
            .child(Self::heading(format!(
                "Planned steps ({})",
                record.total_entries
            )))
            .when(record.entries.len() < record.total_entries, |view| {
                view.child("This preview shows the first 120 steps. Only complete records can be confirmed.")
            })
            .children(record.entries.iter().map(|entry| {
                match entry.role.as_str() {
                    "mkdir" => Self::card().child(Self::path("Create", &entry.to)),
                    "rmdir" => Self::card().child(Self::path("Remove empty", &entry.from)),
                    _ => Self::card()
                        .child(Self::path(if self.reviewing_batch { "Renamed" } else { "Current" }, &entry.from))
                        .child(Self::path(if self.reviewing_batch { "Previous" } else { "Original" }, &entry.to)),
                }
            }))
            .when(!record.issues.is_empty(), |view| {
                view.child(Self::heading("Issues"))
            })
            .children(record.issues.iter().map(|issue| {
                Self::card()
                    .child(issue.file.clone())
                    .child(issue.reason.clone())
            }))
            .when(record.can_apply, |view| {
                let id = record.id.clone();
                let revision = record.revision.clone();
                view.child(Self::button(
                    "review-original-changes",
                    if self.reviewing_batch {
                        "Undo rename batch"
                    } else {
                        "Restore original"
                    },
                    !self.loading,
                    cx,
                    move |this, cx| {
                        this.confirmation = Some(if this.reviewing_batch {
                            OrganizationCommand::Undo {
                                id: id.clone(),
                                revision: revision.clone(),
                            }
                        } else {
                            OrganizationCommand::Restore {
                                id: id.clone(),
                                revision: revision.clone(),
                            }
                        });
                        cx.notify();
                    },
                ))
            })
    }

    fn confirmation(&self, command: &OrganizationCommand, cx: &mut Context<Self>) -> Div {
        let (title, description) = match command {
            OrganizationCommand::Apply { ids } => {
                let folders = self
                    .plan
                    .iter()
                    .flat_map(|plan| &plan.entries)
                    .filter(|entry| {
                        entry.kind.as_deref() == Some("folder") && ids.contains(&entry.id)
                    })
                    .count();
                let files = ids.len() - folders;
                let mut kinds = Vec::new();
                if files > 0 {
                    kinds.push(format!(
                        "{files} {}",
                        if files == 1 { "file" } else { "files" }
                    ));
                }
                if folders > 0 {
                    kinds.push(format!(
                        "{folders} {}",
                        if folders == 1 { "folder" } else { "folders" }
                    ));
                }
                (
                    format!("Rename {}?", kinds.join(" and ")),
                    "LoomTV will rename the selected items and their listed companion files on disk. Your watch progress, lists and skip segments stay with the video.",
                )
            }
            OrganizationCommand::Undo { .. } => (
                "Undo this rename batch?".into(),
                "LoomTV will move the reviewed files back to their previous locations.",
            ),
            OrganizationCommand::Restore { .. } => (
                "Restore original file names?".into(),
                "LoomTV will move the reviewed files to their first recorded names and locations.",
            ),
        };
        Self::card()
            .child(Self::heading(title))
            .child(description)
            .when(
                self.plan
                    .as_ref()
                    .and_then(|plan| plan.may_remove_empty_folders)
                    .unwrap_or(true)
                    && !matches!(command, OrganizationCommand::Undo { .. }),
                |view| view.child("Loom may remove folders emptied by these moves."),
            )
            .child(
                div()
                    .flex()
                    .gap_2()
                    .child(Self::button(
                        "confirm-file-organization",
                        command.label(),
                        true,
                        cx,
                        Self::confirm,
                    ))
                    .child(Self::button(
                        "cancel-file-organization",
                        "Cancel",
                        true,
                        cx,
                        |this, cx| {
                            this.confirmation = None;
                            cx.notify();
                        },
                    )),
            )
    }
}

impl Render for FileOrganization {
    fn render(&mut self, _: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let body = div()
            .id("file-organization")
            .min_h_0()
            .flex()
            .flex_col()
            .w_full()
            .text_sm()
            .on_key_down(cx.listener(|this, event: &KeyDownEvent, window, cx| {
                let key = &event.keystroke;
                match key.key.as_str() {
                    "tab" if key.modifiers.shift => window.focus_prev(),
                    "tab" => window.focus_next(),
                    "escape" if this.confirmation.is_some() => {
                        this.confirmation = None;
                        cx.notify();
                    }
                    "escape" if this.original.is_some() && !this.loading => {
                        this.original = None;
                        cx.notify();
                    }
                    "escape" if this.section != Section::Overview && !this.loading => {
                        this.section = Section::Overview;
                        cx.notify();
                    }
                    _ => return,
                }
                cx.stop_propagation();
            }))
            .child(
                div()
                    .flex()
                    .flex_none()
                    .items_center()
                    .px_5()
                    .pt_5()
                    .pb_4()
                    .gap_2()
                    .child(
                        div()
                            .flex_1()
                            .text_size(px(15.))
                            .font_weight(FontWeight::SEMIBOLD)
                            .child(match self.section {
                                Section::Overview => "File organization",
                                Section::Renames => "Review renames",
                                Section::History => "Rename history",
                                Section::Originals => "Original file names",
                            }),
                    )
                    .child(Self::button(
                        "refresh-organization",
                        "Refresh",
                        !self.loading && self.confirmation.is_none(),
                        cx,
                        Self::activate,
                    ))
                    .child(
                        settings::control("close-organization-dialog", "×", false)
                            .size(px(32.))
                            .px_0()
                            .tooltip(crate::shell::hint("Close file organization"))
                            .when(self.loading, |v| v.opacity(0.5).tab_stop(false))
                            .when(!self.loading, |v| {
                                v.on_click(|_, w, cx| {
                                    if let Some(app) = w.root::<crate::Desktop>().flatten() {
                                        app.update(cx, |app, cx| {
                                            app.select_settings(Tab::Library, cx)
                                        });
                                    }
                                })
                            }),
                    ),
            )
            .child(
                div()
                    .id("organization-dialog-body")
                    .min_h_0()
                    .overflow_y_scroll().restrict_scroll_axis()
                    .px_5()
                    .pb_5()
                    .child(
                        div()
                            .flex()
                            .flex_col()
                            .gap_3()
                            .when(self.loading, |view| view.child("Checking files…"))
                            .when_some(self.result.clone(), |view, result| view.child(result))
                            .when_some(self.notice.clone(), |view, notice| {
                                view.child(div().text_color(theme::error()).child(notice))
                            })
                            .when_some(self.confirmation.as_ref(), |view, command| {
                                view.child(self.confirmation(command, cx))
                            })
                            .when(self.confirmation.is_none(), |view| {
                                view.when_some(self.original.as_ref(), |view, original| {
                                    view.child(self.original(original, cx))
                                })
                                .when(
                                    self.original.is_none(),
                                    |view| {
                                        view.when_some(self.plan.as_ref(), |view, plan| {
                                            view.child(self.plan(plan, cx))
                                        })
                                    },
                                )
                            }),
                    ),
            );
        SettingsFrame::detail(Tab::Library, body)
    }
}

fn checkmark(on: bool) -> Div {
    div()
        .size(px(16.))
        .flex_shrink_0()
        .rounded(px(4.))
        .border_1()
        .border_color(if on {
            theme::accent()
        } else {
            settings::muted_ink()
        })
        .flex()
        .items_center()
        .justify_center()
        .text_size(px(12.))
        .line_height(px(16.))
        .when(on, |v| {
            v.bg(theme::accent())
                .text_color(theme::accent_foreground())
                .child("✓")
        })
}
