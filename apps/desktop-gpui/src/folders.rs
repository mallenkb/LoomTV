use crate::{
    Desktop, Screen, menus,
    settings::{self, RowTarget, SettingsFrame, Tab},
    text_field::TextField,
    theme,
};
use gpui::{AnyElement, Context, Entity, FontWeight, div, prelude::*, px};
use serde::Deserialize;
use serde_json::json;

#[derive(Deserialize)]
pub struct Root {
    id: String,
    kind: String,
    state: String,
    name: Option<String>,
}

#[derive(Default)]
pub struct Folders {
    pub roots: Vec<Root>,
    pub status: String,
    pub confirm: Option<String>,
    pub new_path: Option<(Entity<TextField>, &'static str)>,
    expanded: Option<&'static str>,
    adding: bool,
    show_empty: bool,
}
impl Folders {
    pub(crate) fn collapse(&mut self) {
        self.expanded = None;
        self.adding = false;
        self.confirm = None;
    }
}

const TYPES: [(&str, &str, &str, &str); 4] = [
    (
        "movies",
        "Movies",
        "Films and feature length video",
        "movie",
    ),
    ("tv", "TV Shows", "Series and episodic video", "tv"),
    ("anime", "Anime", "Anime and animated series", "anime"),
    (
        "others",
        "Other folders",
        "Folders with automatic type detection",
        "folders",
    ),
];

impl Desktop {
    pub fn folders(&mut self, cx: &mut Context<Self>) {
        if !self.can_manage {
            return;
        }
        self.cancel_pending(cx);
        self.send("pause", json!({}), cx);
        self.settings_tab = Tab::Library;
        self.show(Screen::Folders, cx);
        self.send("folders", json!({}), cx);
    }

    pub fn folder_page(&self, cx: &mut Context<Self>) -> SettingsFrame {
        self.settings_page(cx)
    }

    pub(crate) fn library_folders(&self, target: &RowTarget, cx: &mut Context<Self>) -> AnyElement {
        let mut body = settings::card();
        if self.folders.adding {
            let mut kinds = div().flex().flex_wrap().gap_2();
            for (i, (kind, label, _, _)) in TYPES.into_iter().enumerate() {
                kinds = kinds.child(settings::action(
                    ("new-kind", i),
                    label,
                    cx,
                    move |app, _, cx| {
                        app.folders.adding = false;
                        app.folders.expanded = Some(kind);
                        app.folders.show_empty = true;
                        menus::pick_folder(kind, app, cx);
                        cx.notify();
                    },
                ));
            }
            body = body.child(
                settings::row()
                    .child(settings::labels(
                        "New library",
                        "Choose the type of folder to add.",
                    ))
                    .child(kinds),
            );
        }
        if let Some((field, kind)) = &self.folders.new_path {
            let kind = *kind;
            body = body.child(
                settings::row()
                    .child(settings::labels(
                        "Folder path",
                        "Enter a path on the server.",
                    ))
                    .child(div().min_w(px(180.)).flex_1().child(field.clone()))
                    .child(settings::action(
                        "save-folder",
                        "Add to library",
                        cx,
                        move |app, _, cx| {
                            if let Some((field, _)) = &app.folders.new_path {
                                let path = field.read(cx).value().trim();
                                if path.is_empty() {
                                    app.notice = "Enter the folder path on the server.".into();
                                    cx.notify();
                                } else {
                                    app.send("addFolder", json!({"kind":kind,"path":path}), cx);
                                }
                            }
                        },
                    ))
                    .child(settings::action(
                        "cancel-path",
                        "Cancel",
                        cx,
                        |app, _, cx| {
                            app.folders.new_path = None;
                            cx.notify();
                        },
                    )),
            );
        }
        let mut hidden = 0;
        for (kind, label, desc, icon) in TYPES {
            let count = self.folders.roots.iter().filter(|r| r.kind == kind).count();
            let open = self.folders.expanded == Some(kind);
            if count == 0 && !self.folders.show_empty && !open {
                hidden += 1;
                continue;
            }
            let header = settings::row()
                .min_h(px(64.))
                .px_3()
                .py(px(10.))
                .id(kind)
                .tab_index(0)
                .cursor_pointer()
                .hover(|v| v.bg(settings::edge()))
                .focus(|v| v.bg(settings::edge()))
                .child(settings::outline(icon))
                .child(settings::labels(label, desc))
                .child(settings::badge(format!(
                    "{count} folder{}",
                    if count == 1 { "" } else { "s" }
                )))
                .child(if open { "⌄" } else { "›" })
                .on_click(cx.listener(move |app, _, _, cx| {
                    app.folders.confirm = None;
                    app.folders.adding = false;
                    app.folders.expanded = if open { None } else { Some(kind) };
                    cx.notify();
                }));
            body = body.child(header);
            if open {
                let mut children = div().pl(px(44.)).pr_4().pb_3().bg(settings::control_bg());
                for (i, root) in self
                    .folders
                    .roots
                    .iter()
                    .enumerate()
                    .filter(|(_, r)| r.kind == kind)
                {
                    let name = root.name.as_deref().unwrap_or(&root.id);
                    let id = root.id.clone();
                    let state = match root.state.as_str() {
                        "online" => "Available",
                        "offline" => "Offline",
                        "unreadable" => "Unreadable",
                        "missing" => "Missing",
                        _ => "Unavailable",
                    };
                    let mut row = settings::row()
                        .px_0()
                        .py_2()
                        .child(
                            div()
                                .flex_1()
                                .min_w_0()
                                .text_sm()
                                .font_weight(FontWeight::MEDIUM)
                                .child(name.to_owned()),
                        )
                        .child(settings::badge(state));
                    if self.folders.confirm.as_deref() == Some(id.as_str()) {
                        row = row
                            .child("Remove this folder?")
                            .child(settings::action(("keep", i), "Cancel", cx, |app, _, cx| {
                                app.folders.confirm = None;
                                cx.notify();
                            }))
                            .child(
                                settings::action(
                                    ("remove", i),
                                    "Remove folder",
                                    cx,
                                    move |app, _, cx| {
                                        app.folders.confirm = None;
                                        app.send("removeFolder", json!({"id":id}), cx);
                                    },
                                )
                                .text_color(theme::error()),
                            );
                    } else {
                        let scan = id.clone();
                        row = row
                            .child(settings::action(
                                ("scan", i),
                                "Scan",
                                cx,
                                move |app, _, cx| app.send("scan", json!({"rootId":scan}), cx),
                            ))
                            .child(settings::action(
                                ("remove", i),
                                "Remove…",
                                cx,
                                move |app, _, cx| {
                                    app.folders.confirm = Some(id.clone());
                                    cx.notify();
                                },
                            ));
                    }
                    children = children.child(row);
                }
                if count == 0 {
                    children = children.child(settings::row().px_0().child(settings::labels(
                        "No folders yet",
                        "Choose a folder on this computer or a mounted network share.",
                    )));
                }
                children = children.child(div().mt_2().flex().child(settings::action(
                    label,
                    "Add folder",
                    cx,
                    move |app, _, cx| menus::pick_folder(kind, app, cx),
                )));
                body = body.child(settings::enter_panel(kind, children));
            }
        }
        if self.folders.roots.is_empty() && !self.folders.show_empty {
            let msg = if self.folders.status.is_empty() && self.notice.is_empty() {
                "Loading library folders…"
            } else if !self.notice.is_empty() && self.folders.status.is_empty() {
                "Could not load library folders."
            } else {
                "No libraries yet. Use New library to add your first folder."
            };
            body = body.child(
                settings::row()
                    .text_xs()
                    .text_color(settings::muted_ink())
                    .child(msg),
            );
        }
        if hidden > 0 || self.folders.show_empty {
            let label = if self.folders.show_empty {
                "Hide empty library types".to_owned()
            } else {
                format!(
                    "Show {hidden} more library type{}",
                    if hidden == 1 { "" } else { "s" }
                )
            };
            body = body.child(
                settings::control("empty-types", label, false)
                    .justify_start()
                    .rounded_none()
                    .text_xs()
                    .on_click(cx.listener(|app, _, _, cx| {
                        app.folders.show_empty = !app.folders.show_empty;
                        app.folders.collapse();
                        cx.notify();
                    })),
            );
        }
        target.mark(
            "Libraries",
            div()
                .flex()
                .flex_col()
                .gap_2()
                .child(
                    div()
                        .flex()
                        .items_center()
                        .gap_2()
                        .child(settings::heading("LIBRARIES").flex_1())
                        .child(settings::action(
                            "reload-folders",
                            "Refresh",
                            cx,
                            |app, _, cx| app.send("folders", json!({}), cx),
                        ))
                        .child(
                            settings::action(
                                "new-library",
                                if self.folders.adding {
                                    "Cancel"
                                } else {
                                    "+  New library"
                                },
                                cx,
                                |app, _, cx| {
                                    app.folders.adding = !app.folders.adding;
                                    app.folders.expanded = None;
                                    app.folders.confirm = None;
                                    cx.notify();
                                },
                            )
                            .bg(theme::accent())
                            .text_color(theme::accent_foreground()),
                        ),
                )
                .child(body),
        )
    }
    pub(crate) fn sync_rows(&self, target: &RowTarget, cx: &mut Context<Self>) -> Vec<AnyElement> {
        [
            (
                "Quick sync",
                "Look for new or changed files.",
                "quick",
                "Sync",
            ),
            (
                "Full scan",
                "Re-read every movie, TV, anime, and other video file.",
                "full",
                "Scan",
            ),
            (
                "Refresh metadata",
                "Download titles, artwork, and ratings again for every item.",
                "metadata",
                "Refresh",
            ),
        ]
        .into_iter()
        .map(|(title, desc, mode, label)| {
            target.mark(
                title,
                settings::row()
                    .child(settings::labels(title, desc))
                    .when(mode == "quick" && !self.folders.status.is_empty(), |v| {
                        v.child(settings::badge(self.folders.status.clone()))
                    })
                    .child(settings::action(title, label, cx, move |app, _, cx| {
                        app.send("scan", json!({"mode":mode}), cx)
                    })),
            )
        })
        .collect()
    }
}
