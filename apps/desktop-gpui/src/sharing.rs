use std::collections::HashSet;

use gpui::{
    ClipboardItem, Context, Div, ElementId, EventEmitter, FocusHandle, FontWeight, KeyDownEvent,
    Render, SharedString, Stateful, Window, div, prelude::*, px,
};
use serde::Deserialize;
use serde_json::{Value, json};

use crate::{
    settings::{self, SettingsFrame, Tab},
    theme,
};

pub enum SharingAction {
    Back,
    Dispatch(Value),
}

#[derive(Default, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct Reply {
    data: Option<Snapshot>,
    invitations: Option<Vec<Invitation>>,
    issued: Option<Issued>,
    events: Option<Vec<AuditEvent>>,
    before: Option<u64>,
    append: bool,
    error: Option<String>,
    notice: Option<String>,
    revoked_id: Option<String>,
}

#[derive(Default, Deserialize)]
#[serde(default, rename_all = "camelCase")]
struct Snapshot {
    selected_profile: String,
    profiles: Vec<Profile>,
    roots: Vec<Root>,
    invitations: Vec<Invitation>,
    can_stream: bool,
    can_download: bool,
    can_audit: bool,
    remote_access: Option<bool>,
}

#[derive(Deserialize)]
struct Profile {
    id: String,
    name: String,
}

#[derive(Deserialize)]
struct Root {
    id: String,
    name: String,
    location: String,
    available: bool,
}

#[derive(Deserialize)]
struct Invitation {
    id: String,
    profile: String,
    #[serde(rename = "rootIds")]
    roots: Vec<String>,
    permissions: Vec<String>,
    state: String,
    expires: String,
}

#[derive(Deserialize)]
struct Issued {
    id: String,
    secret: String,
}

#[derive(Deserialize)]
struct AuditEvent {
    id: String,
    action: String,
    outcome: String,
    date: String,
}

pub struct Sharing {
    model: Snapshot,
    issued: Option<Issued>,
    events: Vec<AuditEvent>,
    before: Option<u64>,
    profile: Option<String>,
    checked: HashSet<String>,
    duration: u64,
    stream: bool,
    download: bool,
    activity: bool,
    ready: bool,
    pending: bool,
    confirm: Option<String>,
    status: String,
    failed: bool,
    focus: FocusHandle,
}

impl EventEmitter<SharingAction> for Sharing {}

impl Sharing {
    pub fn new(cx: &mut Context<Self>) -> Self {
        Self {
            model: Snapshot::default(),
            issued: None,
            events: Vec::new(),
            before: None,
            profile: None,
            checked: HashSet::new(),
            duration: 7,
            stream: true,
            download: false,
            activity: false,
            ready: false,
            pending: false,
            confirm: None,
            status: String::new(),
            failed: false,
            focus: cx.focus_handle(),
        }
    }

    pub fn focus(&self, window: &mut Window) {
        self.focus.focus(window);
    }

    pub fn open(&mut self, cx: &mut Context<Self>) {
        self.dispatch(json!({"action":"sharing-list"}), cx);
    }

    pub fn apply(&mut self, reply: Reply, cx: &mut Context<Self>) {
        self.pending = false;
        self.failed = reply.error.is_some();
        self.status = reply.error.or(reply.notice).unwrap_or_default();
        if let Some(data) = reply.data {
            if self
                .profile
                .as_ref()
                .is_none_or(|id| !data.profiles.iter().any(|profile| &profile.id == id))
            {
                self.profile = Some(data.selected_profile.clone());
            }
            self.checked.retain(|id| {
                data.roots
                    .iter()
                    .any(|root| &root.id == id && root.available)
            });
            self.model = data;
            self.ready = true;
        }
        if let Some(invites) = reply.invitations {
            self.model.invitations = invites;
        }
        if let Some(revoked) = reply.revoked_id
            && let Some(invite) = self
                .model
                .invitations
                .iter_mut()
                .find(|invite| invite.id == revoked)
        {
            invite.state = "revoked".into();
        }
        if let Some(issued) = reply.issued {
            self.issued = Some(issued);
            self.checked.clear();
        }
        if let Some(events) = reply.events {
            if !reply.append {
                self.events.clear();
            }
            let existing: HashSet<_> = self.events.iter().map(|event| event.id.clone()).collect();
            self.events.extend(
                events
                    .into_iter()
                    .filter(|event| !existing.contains(&event.id)),
            );
            self.before = reply.before;
        }
        cx.notify();
    }

    pub fn clear_issue(&mut self, cx: &mut Context<Self>) {
        self.issued = None;
        cx.notify();
    }

    fn dispatch(&mut self, request: Value, cx: &mut Context<Self>) {
        if self.pending {
            return;
        }
        self.failed = false;
        self.pending = true;
        self.status = "Waiting for the server…".into();
        cx.emit(SharingAction::Dispatch(request));
        cx.notify();
    }

    fn create(&mut self, cx: &mut Context<Self>) {
        if self.pending {
            return;
        }
        let Some(profile) = self.profile.clone() else {
            return;
        };
        if self.checked.is_empty() {
            return;
        }
        let root_ids: Vec<_> = self
            .model
            .roots
            .iter()
            .filter(|root| self.checked.contains(&root.id))
            .map(|root| root.id.clone())
            .collect();
        let mut permissions = vec!["library.read"];
        if self.stream && self.model.can_stream {
            permissions.push("stream");
        }
        if self.download && self.model.can_download {
            permissions.push("downloads");
        }
        self.clear_issue(cx);
        self.dispatch(json!({"action":"sharing-create","profileId":profile,"rootIds":root_ids,"permissions":permissions,
            "ttlDays":self.duration}), cx);
    }

    fn refresh_activity(&mut self, older: bool, cx: &mut Context<Self>) {
        let before = older.then_some(self.before).flatten();
        if older && before.is_none() {
            return;
        }
        self.activity = true;
        self.dispatch(json!({"action":"sharing-audit","before":before}), cx);
    }

    fn invitations(&self, cx: &mut Context<Self>) -> Div {
        div()
            .flex()
            .flex_col()
            .gap_3()
            .when_some(self.model.remote_access, |this, enabled| {
                this.child(muted(if enabled {
                    "Remote access is enabled on this server."
                } else {
                    "Remote access is disabled on this server."
                }))
            })
            .when(self.ready, |this| this.child(self.invite_form(cx)))
            .when_some(self.issued.as_ref(), |this, issued| {
                this.child(self.issued(issued, cx))
            })
            .child(
                div()
                    .text_lg()
                    .font_weight(FontWeight::SEMIBOLD)
                    .child("Invitations"),
            )
            .when(self.ready && self.model.invitations.is_empty(), |this| {
                this.child(muted("No invitations."))
            })
            .children(
                self.model
                    .invitations
                    .iter()
                    .enumerate()
                    .map(|(index, invite)| self.invite_row(index, invite, cx)),
            )
    }

    fn invite_form(&self, cx: &mut Context<Self>) -> Div {
        panel()
            .child(
                div()
                    .text_lg()
                    .font_weight(FontWeight::SEMIBOLD)
                    .child("Create invitation"),
            )
            .child("Profile")
            .child(
                div().flex().flex_wrap().gap_2().children(
                    self.model
                        .profiles
                        .iter()
                        .enumerate()
                        .map(|(index, profile)| {
                            let id = profile.id.clone();
                            button(
                                ("invite-profile", index),
                                profile.name.clone(),
                                self.profile.as_ref() == Some(&id),
                            )
                            .on_click(cx.listener(
                                move |this, _, _, cx| {
                                    if !this.pending {
                                        this.profile = Some(id.clone());
                                        this.checked.clear();
                                        cx.notify();
                                    }
                                },
                            ))
                        }),
                ),
            )
            .child("Library folders")
            .when(self.model.roots.is_empty(), |this| {
                this.child(muted("No library folders can be selected."))
            })
            .children(self.model.roots.iter().enumerate().map(|(index, root)| {
                let id = root.id.clone();
                let selected = self.checked.contains(&id);
                let available = root.available;
                div()
                    .flex()
                    .items_center()
                    .gap_2()
                    .child(
                        div()
                            .flex_1()
                            .min_w_0()
                            .child(div().truncate().child(root.name.clone()))
                            .child(muted(root.location.clone())),
                    )
                    .child(
                        button(
                            ("invite-root", index),
                            if selected {
                                "Selected"
                            } else if available {
                                "Select"
                            } else {
                                "Unavailable"
                            },
                            selected,
                        )
                        .when(!available, |this| this.opacity(0.6))
                        .on_click(cx.listener(move |this, _, _, cx| {
                            if available && !this.pending {
                                if !this.checked.remove(&id) {
                                    this.checked.insert(id.clone());
                                }
                                cx.notify();
                            }
                        })),
                    )
            }))
            .child(
                div()
                    .flex()
                    .items_center()
                    .gap_2()
                    .flex_wrap()
                    .child("Expires in")
                    .children(
                        [(1, "1 day"), (7, "7 days"), (30, "30 days")]
                            .into_iter()
                            .enumerate()
                            .map(|(index, (days, label))| {
                                button(("invite-expiry", index), label, self.duration == days)
                                    .on_click(cx.listener(move |this, _, _, cx| {
                                        if !this.pending {
                                            this.duration = days;
                                            cx.notify();
                                        }
                                    }))
                            }),
                    ),
            )
            .when(self.model.can_stream, |v| {
                v.child(
                    settings::row()
                        .px_0()
                        .child(settings::labels("Allow playback", ""))
                        .child(settings::switch("invite-stream", self.stream).on_click(
                            cx.listener(|this, _, _, cx| {
                                if !this.pending {
                                    this.stream = !this.stream;
                                    cx.notify();
                                }
                            }),
                        )),
                )
            })
            .when(self.model.can_download, |v| {
                v.child(
                    settings::row()
                        .px_0()
                        .child(settings::labels("Allow downloads", ""))
                        .child(settings::switch("invite-download", self.download).on_click(
                            cx.listener(|this, _, _, cx| {
                                if !this.pending {
                                    this.download = !this.download;
                                    cx.notify();
                                }
                            }),
                        )),
                )
            })
            .child(
                div().flex().child(
                    button("create-invitation", "Create invitation", true)
                        .when(self.pending || self.checked.is_empty(), |this| {
                            this.opacity(0.55)
                        })
                        .on_click(cx.listener(|this, _, _, cx| this.create(cx))),
                ),
            )
    }

    fn issued(&self, issued: &Issued, cx: &mut Context<Self>) -> Div {
        panel().child(div().text_lg().font_weight(FontWeight::SEMIBOLD).child("Invitation created"))
            .child(issued.id.clone())
            .child(muted("Share the invitation ID and secret with the recipient. The secret is available until you dismiss it or leave this screen."))
            .child(div().flex().gap_2().flex_wrap()
                .child(button("copy-invitation-id", "Copy ID", false).on_click(cx.listener(|this, _, _, cx| {
                    if let Some(issued) = &this.issued { cx.write_to_clipboard(ClipboardItem::new_string(issued.id.clone())); this.status = "Invitation ID copied.".into(); cx.notify(); }
                })))
                .child(button("copy-invitation-secret", "Copy secret", true).on_click(cx.listener(|this, _, _, cx| {
                    if let Some(issued) = &this.issued { cx.write_to_clipboard(ClipboardItem::new_string(issued.secret.clone())); this.status = "Invitation secret copied.".into(); cx.notify(); }
                })))
                .child(button("dismiss-invitation", "Done", false).on_click(cx.listener(|this, _, _, cx| this.clear_issue(cx)))))
    }

    fn invite_row(&self, index: usize, invite: &Invitation, cx: &mut Context<Self>) -> Div {
        let id = invite.id.clone();
        let can_revoke = matches!(invite.state.as_str(), "pending" | "accepted");
        let state = match invite.state.as_str() {
            "pending" => "Pending",
            "accepted" => "Accepted",
            "revoked" => "Revoked",
            "expired" => "Expired",
            _ => "Unavailable",
        };
        let permissions = invite
            .permissions
            .iter()
            .filter_map(|permission| match permission.as_str() {
                "library.read" => Some("Library access"),
                "stream" => Some("Playback"),
                "downloads" => Some("Downloads"),
                _ => None,
            })
            .collect::<Vec<_>>()
            .join(", ");
        let folders = invite
            .roots
            .iter()
            .map(|id| {
                self.model
                    .roots
                    .iter()
                    .find(|root| &root.id == id)
                    .map_or("Unavailable folder", |root| root.name.as_str())
            })
            .collect::<Vec<_>>()
            .join(", ");
        let confirming = self.confirm.as_ref() == Some(&id);
        panel().child(
            div()
                .flex()
                .gap_2()
                .items_center()
                .child(
                    div()
                        .flex_1()
                        .min_w_0()
                        .child(
                            div()
                                .font_weight(FontWeight::SEMIBOLD)
                                .child(invite.profile.clone()),
                        )
                        .child(muted(invite.id.clone()))
                        .child(muted(permissions))
                        .when(!folders.is_empty(), |this| this.child(muted(folders)))
                        .child(muted(format!("Expires {}", invite.expires))),
                )
                .child(settings::badge(state))
                .when(can_revoke, |this| {
                    this.child(
                        button(
                            ("revoke-invite", index),
                            if confirming {
                                "Confirm revoke"
                            } else {
                                "Revoke"
                            },
                            false,
                        )
                        .on_click(cx.listener(move |this, _, _, cx| {
                            if this.pending {
                                return;
                            }
                            if this.confirm.as_ref() == Some(&id) {
                                this.confirm = None;
                                if this.issued.as_ref().is_some_and(|issued| issued.id == id) {
                                    this.clear_issue(cx);
                                }
                                this.dispatch(json!({"action":"sharing-revoke","id":id}), cx);
                            } else {
                                this.confirm = Some(id.clone());
                                cx.notify();
                            }
                        })),
                    )
                })
                .when(confirming, |this| {
                    this.child(
                        button(("cancel-revoke-invite", index), "Cancel", false).on_click(
                            cx.listener(|this, _, _, cx| {
                                this.confirm = None;
                                cx.notify();
                            }),
                        ),
                    )
                }),
        )
    }

    fn activity(&self, cx: &mut Context<Self>) -> Div {
        div()
            .flex()
            .flex_col()
            .gap_2()
            .child(
                div()
                    .text_lg()
                    .font_weight(FontWeight::SEMIBOLD)
                    .child("Server activity"),
            )
            .when(!self.pending && self.events.is_empty(), |this| {
                this.child(muted("No activity to display."))
            })
            .children(self.events.iter().map(|event| {
                panel()
                    .child(event.action.clone())
                    .child(muted(format!("{} · {}", event.outcome, event.date)))
            }))
            .when(self.before.is_some(), |this| {
                this.child(
                    div().flex().child(
                        button("older-activity", "Older events", false).on_click(
                            cx.listener(|this, _, _, cx| this.refresh_activity(true, cx)),
                        ),
                    ),
                )
            })
    }
}

impl Render for Sharing {
    fn render(&mut self, _: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let body = div()
            .id("sharing")
            .track_focus(&self.focus)
            .tab_group()
            .w_full()
            .on_key_down(cx.listener(|_, e: &KeyDownEvent, _, cx| {
                if e.keystroke.key == "escape" {
                    cx.emit(SharingAction::Back);
                    cx.stop_propagation();
                }
            }))
            .child(
                div()
                    .flex()
                    .flex_wrap()
                    .items_center()
                    .gap_2()
                    .mb_2()
                    .child(settings::heading("SHARE THIS LIBRARY").flex_1())
                    .when(self.model.can_audit, |v| {
                        v.child(
                            button("sharing-invitations", "Invitations", !self.activity).on_click(
                                cx.listener(|this, _, _, cx| {
                                    if !this.pending {
                                        this.activity = false;
                                        this.open(cx);
                                    }
                                }),
                            ),
                        )
                        .child(
                            button("sharing-activity", "Activity", self.activity).on_click(
                                cx.listener(|this, _, _, cx| {
                                    if !this.pending {
                                        this.refresh_activity(false, cx);
                                    }
                                }),
                            ),
                        )
                    })
                    .child(
                        button("sharing-refresh", "Refresh", false).on_click(cx.listener(
                            |this, _, _, cx| {
                                if this.activity {
                                    this.refresh_activity(false, cx)
                                } else {
                                    this.open(cx)
                                }
                            },
                        )),
                    )
                    .child(
                        button("sharing-back", "Back to library", false)
                            .on_click(cx.listener(|_, _, _, cx| cx.emit(SharingAction::Back))),
                    ),
            )
            .when(!self.status.is_empty(), |v| {
                v.child(
                    muted(self.status.clone())
                        .mb_2()
                        .when(self.failed, |v| v.text_color(theme::error())),
                )
            })
            .child(if self.activity {
                self.activity(cx)
            } else {
                self.invitations(cx)
            });
        SettingsFrame::detail(Tab::Network, body)
    }
}

fn muted(value: impl Into<SharedString>) -> Div {
    div()
        .text_xs()
        .line_height(px(20.))
        .text_color(settings::muted_ink())
        .child(value.into())
}
fn panel() -> Div {
    settings::card().p_4().gap_2()
}
fn button(id: impl Into<ElementId>, label: impl Into<SharedString>, active: bool) -> Stateful<Div> {
    settings::control(id, label, active)
}
