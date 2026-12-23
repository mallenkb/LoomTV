use crate::ui::ScrollAxisExt as _;
use std::{
    cell::RefCell,
    collections::HashMap,
    rc::Rc,
    time::{Duration, Instant},
};

use crate::{
    profile_avatar::{self, AVATARS, COLORS},
    text_field::TextField,
    theme,
};
use gpui::{
    Animation, AnimationExt, Bounds, BoxShadow, Context, Div, ElementId, Entity, EventEmitter,
    FocusHandle, Focusable, FontWeight, KeyDownEvent, ObjectFit, PathBuilder, Pixels, Render,
    ScrollHandle, SharedString, Stateful, Subscription, Window, canvas, div, ease_in_out, img,
    point, prelude::*, px,
};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Profile {
    id: String,
    name: SharedString,
    #[serde(default, alias = "type")]
    kind: String,
    #[serde(default)]
    is_guest: bool,
    #[serde(default)]
    has_pin: bool,
    #[serde(default)]
    avatar_key: SharedString,
    #[serde(default)]
    color_key: SharedString,
}
impl Profile {
    fn kid(&self) -> bool {
        matches!(self.kind.as_str(), "child" | "kid")
    }
}

#[derive(Clone, PartialEq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Limits {
    maximum_age: Option<u8>,
    country: String,
    allow_unrated: bool,
    #[serde(default)]
    allowed_root_ids: Option<Vec<String>>,
}

impl Limits {
    fn child(age: Option<u8>) -> Self {
        Self {
            maximum_age: age,
            country: "US".into(),
            allow_unrated: false,
            allowed_root_ids: None,
        }
    }
}

#[derive(Deserialize)]
struct Folder {
    id: String,
    name: String,
}

/// New viewers supply selection and capabilities with the list. Older viewers
/// only supply the array consumed by Accounts::new.
#[derive(Default, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct Gate {
    profiles: Vec<Profile>,
    current_id: Option<String>,
    owner_id: Option<String>,
    can_manage: bool,
    can_create: bool,
    remote_create: bool,
    extended_editor: bool,
    owner_recovery: bool,
    profile_ordering: bool,
    avatar_uploads: bool,
    profile_transfers: bool,
    load_error: Option<String>,
    transfer_message: Option<String>,
    automatic_sign_in: Option<bool>,
    folders: Vec<Folder>,
    editing: bool,
    restore_id: Option<String>,
}

#[derive(Deserialize)]
#[serde(untagged)]
pub enum ProfileList {
    Legacy(Vec<Profile>),
    Detailed(Gate),
}

impl From<Vec<Profile>> for ProfileList {
    fn from(profiles: Vec<Profile>) -> Self {
        Self::Legacy(profiles)
    }
}

impl ProfileList {
    fn into_gate(self) -> Gate {
        match self {
            Self::Detailed(gate) => gate,
            Self::Legacy(profiles) => Gate {
                profiles,
                can_manage: true,
                can_create: true,
                ..Default::default()
            },
        }
    }
}

pub enum Action {
    Submit(Value),
    Viewer,
}

#[derive(Clone, Copy, PartialEq)]
enum Page {
    SignIn,
    Picker,
    Pin(usize),
    Editor(Option<usize>),
}
#[derive(Clone, Copy, PartialEq)]
enum Pending {
    Select,
    LoadLimits,
    Upload,
    SaveLimits,
    Save,
    SignIn,
    Reset,
    Manage,
}
#[derive(Clone, Copy, PartialEq)]
enum Menu {
    Country,
    Age,
}
#[derive(Clone, Copy)]
enum ButtonStyle {
    Primary,
    Outline,
    Link,
    Danger,
}

const COUNTRIES: [(&str, &str); 4] = [
    ("US", "United States"),
    ("GB", "United Kingdom"),
    ("CA", "Canada"),
    ("AU", "Australia"),
];
const AGES: [u8; 10] = [0, 7, 8, 12, 13, 14, 15, 16, 17, 18];
const RED_700: u32 = 0xb91c1c;
const RED_900: u32 = 0x7f1d1d;
const MOTION: Duration = Duration::from_millis(150);

struct Draft {
    avatar: SharedString,
    color: SharedString,
    kid: bool,
    limits: Limits,
    original_limits: Option<Limits>,
    remove_pin: bool,
    confirm_delete: bool,
    menu: Option<Menu>,
}
impl Default for Draft {
    fn default() -> Self {
        Self {
            avatar: AVATARS[0].into(),
            color: COLORS[0].0.into(),
            kid: false,
            limits: Limits::child(None),
            original_limits: None,
            remove_pin: false,
            confirm_delete: false,
            menu: None,
        }
    }
}

#[derive(Default)]
struct Navigation {
    handles: RefCell<HashMap<ElementId, FocusHandle>>,
    visible: Rc<RefCell<Vec<(FocusHandle, Bounds<Pixels>)>>>,
}
impl Navigation {
    fn handle(&self, id: &ElementId, cx: &mut Context<Accounts>) -> FocusHandle {
        self.handles
            .borrow_mut()
            .entry(id.clone())
            .or_insert_with(|| cx.focus_handle().tab_stop(true))
            .clone()
    }

    // The prepaint pass records each rectangle once. Directional navigation
    // uses the same center-to-center score as ProfileGate, including wrap rows.
    fn marker(&self, focus: FocusHandle) -> impl IntoElement {
        let visible = self.visible.clone();
        canvas(
            move |bounds, _, _| visible.borrow_mut().push((focus, bounds)),
            |_, _, _, _| {},
        )
        .absolute()
        .inset_0()
        .size_full()
    }

    fn move_focus(&self, key: &str, reverse: bool, scroll: &ScrollHandle, window: &mut Window) {
        let visible = self.visible.borrow();
        if visible.is_empty() {
            return;
        }
        let current = visible
            .iter()
            .position(|(handle, _)| handle.is_focused(window));
        let next = if key == "tab" {
            match current {
                Some(i) if reverse => (i + visible.len() - 1) % visible.len(),
                Some(i) => (i + 1) % visible.len(),
                None if reverse => visible.len() - 1,
                None => 0,
            }
        } else {
            let origin = visible[current.unwrap_or(0)].1.center();
            let best = visible
                .iter()
                .enumerate()
                .filter_map(|(i, (_, b))| {
                    let offset = b.center() - origin;
                    let (forward, cross) = match key {
                        "left" => (-offset.x, offset.y),
                        "right" => (offset.x, offset.y),
                        "up" => (-offset.y, offset.x),
                        _ => (offset.y, offset.x),
                    };
                    (forward > px(4.)).then_some((i, forward + cross.abs() * 2.))
                })
                .min_by(|a, b| a.1.cmp(&b.1));
            let Some((i, _)) = best else { return };
            i
        };
        let (handle, bounds) = &visible[next];
        handle.focus(window);
        let view = scroll.bounds();
        let dy = if bounds.top() < view.top() {
            view.top() - bounds.top()
        } else if bounds.bottom() > view.bottom() {
            view.bottom() - bounds.bottom()
        } else {
            px(0.)
        };
        if dy != px(0.) {
            scroll.set_offset(scroll.offset() + point(px(0.), dy));
        }
    }
}

#[derive(Clone, Copy)]
struct Motion {
    hot: bool,
    from: f32,
    start: Instant,
    revision: usize,
}
impl Motion {
    fn progress(self) -> f32 {
        let t = (self.start.elapsed().as_secs_f32() / MOTION.as_secs_f32()).min(1.);
        let target = if self.hot { 1. } else { 0. };
        self.from + (target - self.from) * ease_in_out(t)
    }
}

pub struct Accounts {
    gate: Gate,
    page: Page,
    editing: bool,
    invite: bool,
    name: Entity<TextField>,
    secret: Entity<TextField>,
    reset: Entity<TextField>,
    draft: Draft,
    pin: String,
    show_reset: bool,
    pending: Option<Pending>,
    status: String,
    root: FocusHandle,
    focus_on_open: bool,
    nav: Navigation,
    scroll: ScrollHandle,
    keyboard_focus: bool,
    hovered: Option<usize>,
    motion: RefCell<HashMap<usize, Motion>>,
    _inputs: Vec<Subscription>,
}

impl EventEmitter<Action> for Accounts {}

impl Accounts {
    pub fn new(profiles: Option<impl Into<ProfileList>>, cx: &mut Context<Self>) -> Self {
        let page = if profiles.is_some() {
            Page::Picker
        } else {
            Page::SignIn
        };
        let gate = profiles.map(|p| p.into().into_gate()).unwrap_or_default();
        let name = cx.new(|cx| {
            TextField::new(
                "",
                if page == Page::SignIn {
                    "Username"
                } else {
                    "Name"
                },
                cx,
            )
        });
        let secret = cx.new(|cx| TextField::new("", "Password", cx).masked());
        let reset = cx.new(|cx| TextField::new("", "Type RESET", cx));
        let inputs = vec![
            cx.observe(&name, |this, field, cx| {
                if matches!(this.page, Page::Editor(_)) && !field.read(cx).is_composing() {
                    let value = field.read(cx).value();
                    if value.encode_utf16().count() > 30 && this.original_name() != Some(value) {
                        let mut len = 0;
                        let trimmed: String = value
                            .chars()
                            .take_while(|c| {
                                len += c.len_utf16();
                                len <= 30
                            })
                            .collect();
                        field.update(cx, |field, cx| field.set_value(trimmed, cx));
                    }
                }
                cx.notify();
            }),
            cx.observe(&secret, |_, _, cx| cx.notify()),
            cx.observe(&reset, |_, _, cx| cx.notify()),
        ];
        Self {
            editing: gate.editing,
            gate,
            page,
            name,
            secret,
            reset,
            root: cx.focus_handle(),
            invite: false,
            draft: Draft::default(),
            pin: String::with_capacity(4),
            show_reset: false,
            pending: None,
            status: String::new(),
            focus_on_open: true,
            nav: Navigation::default(),
            scroll: ScrollHandle::new(),
            keyboard_focus: false,
            hovered: None,
            motion: Default::default(),
            _inputs: inputs,
        }
    }

    fn profile(&self) -> Option<&Profile> {
        match self.page {
            Page::Editor(Some(i)) | Page::Pin(i) => self.gate.profiles.get(i),
            _ => None,
        }
    }

    fn original_name(&self) -> Option<&str> {
        self.profile().map(|p| p.name.as_str())
    }
    fn is_owner(&self, p: &Profile) -> bool {
        p.kind == "owner" || self.gate.owner_id.as_ref() == Some(&p.id)
    }

    pub fn failed(&mut self, message: String, cx: &mut Context<Self>) {
        self.status = if matches!(self.page, Page::Pin(_)) && self.pending == Some(Pending::Select)
        {
            self.pin.clear();
            "That PIN could not be accepted.".into()
        } else {
            message
        };
        self.pending = None;
        cx.notify();
    }

    fn request(&mut self, pending: Pending, data: Value, cx: &mut Context<Self>) {
        if self.pending.is_some() {
            return;
        }
        self.pending = Some(pending);
        self.status.clear();
        cx.emit(Action::Submit(data));
        cx.notify();
    }

    pub fn set_limits(&mut self, id: String, limits: Limits, saved: bool, cx: &mut Context<Self>) {
        if self.profile().map(|p| &p.id) != Some(&id)
            || self.pending
                != Some(if saved {
                    Pending::SaveLimits
                } else {
                    Pending::LoadLimits
                })
        {
            return;
        }
        self.draft.original_limits = Some(limits.clone());
        self.draft.limits = limits;
        self.pending = None;
        self.status.clear();
        if saved {
            self.save(cx);
        } else {
            cx.notify();
        }
    }

    fn transition(&mut self, page: Page, cx: &mut Context<Self>) {
        self.page = page;
        self.status.clear();
        self.pin.clear();
        self.show_reset = false;
        self.reset.update(cx, |f, cx| f.set_value("", cx));
        self.hovered = None;
        self.motion.borrow_mut().clear();
        self.scroll.set_offset(Default::default());
        self.focus_on_open = true;
        cx.notify();
    }

    fn open_editor(&mut self, index: Option<usize>, cx: &mut Context<Self>) {
        self.draft = Draft::default();
        self.transition(Page::Editor(index), cx);
        let p = index.map(|i| &self.gate.profiles[i]);
        if let Some(p) = p {
            if !p.avatar_key.is_empty() {
                self.draft.avatar = p.avatar_key.clone();
            }
            if !p.color_key.is_empty() {
                self.draft.color = p.color_key.clone();
            }
            self.draft.kid = p.kid();
        }
        self.name.update(cx, |f, cx| {
            f.set_value(p.map(|p| p.name.as_str()).unwrap_or(""), cx)
        });
        if let Some(p) = p.filter(|p| p.kid() || self.gate.extended_editor) {
            self.request(
                Pending::LoadLimits,
                json!({"action":"loadLimits","id":p.id}),
                cx,
            );
        }
    }

    fn select(&mut self, index: usize, cx: &mut Context<Self>) {
        let p = &self.gate.profiles[index];
        self.gate.restore_id = Some(p.id.clone());
        if self.editing {
            self.open_editor(Some(index), cx);
        } else if p.has_pin {
            self.transition(Page::Pin(index), cx);
        } else {
            self.request(
                Pending::Select,
                json!({"action":"selectProfile","id":p.id}),
                cx,
            );
        }
    }

    fn back(&mut self, cx: &mut Context<Self>) {
        if self.pending.is_some() {
            return;
        }
        match self.page {
            Page::Editor(_) if self.draft.menu.take().is_some() => cx.notify(),
            Page::Editor(_) | Page::Pin(_) => self.transition(Page::Picker, cx),
            Page::Picker if self.editing => {
                self.editing = false;
                self.transition(Page::Picker, cx);
            }
            Page::Picker if self.gate.current_id.is_some() => {
                self.request(Pending::Select, json!({"action":"returnToProfile"}), cx)
            }
            _ => {}
        }
    }

    fn sign_in(&mut self, cx: &mut Context<Self>) {
        let name = self.name.read(cx).value().trim();
        let secret = self.secret.read(cx).value();
        if secret.is_empty() || (self.invite && name.is_empty()) {
            self.failed(
                if self.invite {
                    "Enter the invitation ID and secret."
                } else {
                    "Enter your password."
                }
                .into(),
                cx,
            );
            return;
        }
        let data = json!({"action":if self.invite {"acceptInvitation"} else {"signIn"}, "name":name,"secret":secret});
        self.secret.update(cx, |f, cx| f.set_value("", cx));
        self.request(Pending::SignIn, data, cx);
    }

    fn unlock_key(&mut self, key: &str, cx: &mut Context<Self>) {
        let Page::Pin(index) = self.page else { return };
        if self.pending.is_some() {
            return;
        }
        self.status.clear();
        if key == "Back" {
            self.back(cx);
            return;
        }
        if key == "Delete" {
            self.pin.pop();
        } else if key.len() == 1 && key.as_bytes()[0].is_ascii_digit() && self.pin.len() < 4 {
            self.pin.push_str(key);
        }
        if self.pin.len() == 4 {
            self.request(
                Pending::Select,
                json!({"action":"selectProfile","id":self.gate.profiles[index].id,"pin":self.pin}),
                cx,
            );
        }
        cx.notify();
    }

    fn save_ready(&self, cx: &Context<Self>) -> bool {
        !self.name.read(cx).value().trim().is_empty()
            && (self.pin.is_empty() || self.pin.len() == 4)
            && (!self.draft.kid || self.draft.limits.maximum_age.is_some())
            && (!self.profile().is_some_and(|p| p.kid()) || self.draft.original_limits.is_some())
    }

    fn save(&mut self, cx: &mut Context<Self>) {
        let Page::Editor(index) = self.page else {
            return;
        };
        if self.pending.is_some() || !self.save_ready(cx) {
            return;
        }
        let p = index.map(|i| &self.gate.profiles[i]);
        let name = self.name.read(cx).value().trim();
        let draft = &self.draft;
        let mut updates = json!({"name":name,"avatarKey":draft.avatar,"colorKey":draft.color});
        if !p.is_some_and(|p| self.is_owner(p)) {
            updates["kind"] = json!(if draft.kid { "child" } else { "adult" });
        }
        let changed_limits = draft.kid && draft.original_limits.as_ref() != Some(&draft.limits);
        if changed_limits {
            updates["restrictions"] = json!(draft.limits);
        }
        let mut data = json!({"action":if index.is_some() {"editProfile"} else {"addProfile"},
            "id":p.map(|p| &p.id),"name":name,"kind":updates["kind"],"updates":updates,"returnToEdit":self.editing});
        if !self.pin.is_empty() {
            data["pin"] = json!(self.pin);
        }
        if draft.remove_pin {
            data["pin"] = Value::Null;
        }
        if !self.gate.extended_editor {
            let unsupported = data.get("pin").is_some()
                || match p {
                    Some(p) => draft.kid != p.kid(),
                    None => {
                        draft.avatar != AVATARS[0]
                            || draft.color != COLORS[0].0
                            || (draft.kid && draft.limits != Limits::child(Some(12)))
                    }
                };
            if unsupported {
                self.failed(
                    "This server connection cannot save these profile changes.".into(),
                    cx,
                );
                return;
            }
            if changed_limits && let Some(p) = p {
                self.request(
                    Pending::SaveLimits,
                    json!({"action":"saveLimits","id":p.id,"limits":draft.limits}),
                    cx,
                );
                return;
            }
        }
        self.request(Pending::Save, data, cx);
    }

    fn control(
        &self,
        id: impl Into<ElementId>,
        enabled: bool,
        cx: &mut Context<Self>,
        action: impl Fn(&mut Self, &mut Window, &mut Context<Self>) + 'static,
    ) -> Stateful<Div> {
        let id = id.into();
        let focus = self.nav.handle(&id, cx);
        div()
            .relative()
            .id(id)
            .when(enabled && self.pending.is_none(), |el| {
                el.track_focus(&focus)
                    .tab_index(0)
                    .cursor_pointer()
                    .when(self.keyboard_focus, |el| {
                        el.focus(|s| s.shadow(ring(theme::accent(), 2.)))
                    })
                    .active(|s| s.opacity(0.88))
                    .child(self.nav.marker(focus))
                    .on_click(cx.listener(move |this, _, w, cx| {
                        if this.pending.is_none() {
                            action(this, w, cx)
                        }
                    }))
            })
            .when(!enabled || self.pending.is_some(), |el| el.opacity(0.5))
    }

    fn button(
        &self,
        label: &'static str,
        style: ButtonStyle,
        enabled: bool,
        cx: &mut Context<Self>,
        action: impl Fn(&mut Self, &mut Window, &mut Context<Self>) + 'static,
    ) -> Stateful<Div> {
        let el = self
            .control(label, enabled, cx, action)
            .flex()
            .items_center()
            .justify_center()
            .flex_none()
            .text_sm()
            .font_weight(FontWeight::MEDIUM)
            .line_height(px(20.));
        match style {
            ButtonStyle::Primary => el
                .h_9()
                .px_3()
                .rounded_full()
                .bg(theme::accent())
                .text_color(theme::accent_foreground())
                .hover(|s| s.bg(theme::accent().blend(theme::control_veil()))),
            ButtonStyle::Outline => el
                .h_9()
                .px_3()
                .rounded_full()
                .border_1()
                .border_color(theme::border())
                .bg(theme::surface_2())
                .hover(|s| s.bg(theme::surface_3())),
            ButtonStyle::Link => el
                .rounded_sm()
                .text_xs()
                .text_color(theme::muted())
                .hover(|s| s.text_color(theme::text())),
            ButtonStyle::Danger => el
                .px_4()
                .py_2()
                .rounded_full()
                .bg(gpui::rgb(RED_700))
                .text_xs()
                .font_weight(FontWeight::SEMIBOLD),
        }
        .when(label == "Back", |v| {
            v.gap_2().child(icon(Icon::Left, px(16.)))
        })
        .child(label)
    }

    fn field(&self, field: &Entity<TextField>, cx: &Context<Self>) -> Div {
        div()
            .relative()
            .w_full()
            .child(field.clone())
            .child(self.nav.marker(field.read(cx).focus_handle(cx)))
    }

    fn header(&self, cx: &mut Context<Self>) -> Div {
        let mut header = div()
            .w_full()
            .min_h(px(112.))
            .flex_none()
            .px_6()
            .pt(px(56.))
            .pb_6()
            .flex()
            .items_center()
            .justify_between();
        let back = matches!(self.page, Page::Editor(_))
            || (self.page == Page::Picker && (self.editing || self.gate.current_id.is_some()));
        header = if back {
            header.child(
                self.button("Back", ButtonStyle::Outline, true, cx, |this, _, cx| {
                    this.back(cx)
                }),
            )
        } else {
            header.child(div())
        };
        match self.page {
            Page::Picker if self.editing => {
                header.child(
                    self.button("Done", ButtonStyle::Primary, true, cx, |this, _, cx| {
                        this.editing = false;
                        this.transition(Page::Picker, cx)
                    }),
                )
            }
            Page::Picker if self.gate.can_manage => header.child(self.button(
                "Edit Profiles",
                ButtonStyle::Outline,
                true,
                cx,
                |this, _, cx| {
                    this.editing = true;
                    this.transition(Page::Picker, cx)
                },
            )),
            Page::Editor(_) => header.child(self.button(
                if self.pending == Some(Pending::Save) {
                    "Saving…"
                } else {
                    "Save"
                },
                ButtonStyle::Primary,
                self.save_ready(cx),
                cx,
                |this, _, cx| this.save(cx),
            )),
            _ => header,
        }
    }

    fn scale_circle(
        &self,
        index: usize,
        circle: Div,
        extent: Pixels,
        growth: f32,
        hot: bool,
    ) -> gpui::AnyElement {
        let now = Instant::now();
        let mut motion = self.motion.borrow_mut();
        let state = motion.entry(index).or_insert(Motion {
            hot: false,
            from: 0.,
            start: now,
            revision: 0,
        });
        if state.hot != hot {
            *state = Motion {
                hot,
                from: state.progress(),
                start: now,
                revision: state.revision + 1,
            };
        }
        if state.revision != 0 && state.start.elapsed() < MOTION {
            let from = state.from;
            let to = if hot { 1. } else { 0. };
            circle
                .with_animation(
                    ("profile-scale", state.revision),
                    Animation::new(MOTION).with_easing(ease_in_out),
                    move |el, t| el.size(extent * (1. + growth * (from + (to - from) * t))),
                )
                .into_any_element()
        } else {
            circle
                .size(extent * if hot { 1. + growth } else { 1. })
                .into_any_element()
        }
    }

    fn watch_hover(
        &self,
        button: Stateful<Div>,
        index: usize,
        cx: &Context<Self>,
    ) -> Stateful<Div> {
        button.on_hover(cx.listener(move |this, inside, _, cx| {
            if *inside {
                this.hovered = Some(index);
            } else if this.hovered == Some(index) {
                this.hovered = None;
            }
            cx.notify();
        }))
    }

    fn card(
        &self,
        index: usize,
        profile: Option<&Profile>,
        viewport: Pixels,
        window: &Window,
        cx: &mut Context<Self>,
    ) -> Stateful<Div> {
        let id = ElementId::named_usize("profile-card", index);
        let hot = self.hovered == Some(index)
            || (self.keyboard_focus && self.nav.handle(&id, cx).is_focused(window));
        let extent = theme::clamp(88., viewport * 0.10, 176.);
        let active = profile.is_some_and(|p| self.gate.current_id.as_ref() == Some(&p.id));
        let mut circle = div()
            .relative()
            .size(extent)
            .flex_none()
            .rounded_full()
            .flex()
            .items_center()
            .justify_center();
        let name = if let Some(p) = profile {
            circle = circle
                .border_4()
                .border_color(if active || hot {
                    theme::accent()
                } else {
                    theme::accent_alpha(0.)
                })
                .when(active, |el| el.shadow(ring(theme::accent_alpha(0.35), 2.)))
                .child(portrait(&p.avatar_key, &p.color_key, extent))
                .when(self.editing, |el| {
                    let size = theme::clamp(30., viewport * 0.028, 42.);
                    el.child(
                        div()
                            .absolute()
                            .bottom_0()
                            .right_0()
                            .size(size)
                            .rounded_full()
                            .shadow_lg()
                            .bg(theme::text())
                            .text_color(theme::bg())
                            .flex()
                            .items_center()
                            .justify_center()
                            .child(icon(Icon::Pencil, size * 0.45)),
                    )
                });
            p.name.clone()
        } else {
            circle = circle
                .bg(theme::surface_2())
                .when(hot, |el| el.shadow(ring(theme::accent(), 4.)))
                .text_color(if hot { theme::text() } else { theme::muted() })
                .child(icon(Icon::Plus, extent * 0.38));
            "Add profile".into()
        };
        let circle = self.scale_circle(index, circle, extent, 0.05, hot);
        let add = profile.is_none();
        let card = self
            .control(id, true, cx, move |this, _, cx| {
                if add {
                    this.gate.restore_id = None;
                    this.open_editor(None, cx)
                } else {
                    this.select(index, cx)
                }
            })
            .group("profile-card")
            .w(theme::clamp(112., viewport * 0.12, 200.))
            .p_2()
            .rounded_xl()
            .flex_none()
            .flex()
            .flex_col()
            .items_center()
            .gap_3()
            .focus(|s| s.shadow(Vec::new()))
            .child(
                div()
                    .size(extent)
                    .flex_none()
                    .flex()
                    .items_center()
                    .justify_center()
                    .child(circle),
            );
        let mut labels = div()
            .max_w_full()
            .flex()
            .flex_col()
            .items_center()
            .gap_1()
            .child(
                div()
                    .max_w_full()
                    .truncate()
                    .text_base()
                    .line_height(px(24.))
                    .font_weight(FontWeight::MEDIUM)
                    .text_color(if hot { theme::text() } else { theme::muted() })
                    .group_hover("profile-card", |s| s.text_color(theme::text()))
                    .child(name),
            );
        if let Some(p) = profile {
            labels = labels.child(
                div()
                    .flex()
                    .flex_wrap()
                    .items_center()
                    .justify_center()
                    .min_h_5()
                    .gap_1()
                    .when(active && !self.editing, |el| {
                        el.child(pill("CURRENT", true))
                    })
                    .when(p.kid(), |el| el.child(pill("KIDS", false)))
                    .when(p.has_pin, |el| {
                        el.child(
                            div()
                                .text_color(theme::muted())
                                .child(icon(Icon::Lock, px(14.))),
                        )
                    }),
            );
        }
        self.watch_hover(card.child(labels), index, cx)
    }

    fn picker(&self, window: &Window, cx: &mut Context<Self>) -> Div {
        let view = window.viewport_size();
        let mut cards = div()
            .w_full()
            .max_w(px(900.))
            .flex()
            .flex_wrap()
            .items_start()
            .justify_center()
            .gap(theme::clamp(16., view.width * 0.03, 44.));
        let profiles: Vec<_> = self
            .gate
            .profiles
            .iter()
            .enumerate()
            .filter(|(_, p)| !p.is_guest && p.kind != "guest")
            .collect();
        for (order, &(i, p)) in profiles.iter().enumerate() {
            let mut entry = div()
                .flex_none()
                .flex()
                .flex_col()
                .items_center()
                .child(self.card(i, Some(p), view.width, window, cx));
            if self.editing && self.gate.profile_ordering {
                let mut arrows = div().mt_1().flex().gap_1();
                for (right, enabled) in [(false, order > 0), (true, order + 1 < profiles.len())] {
                    arrows=arrows.child(self.control((if right{"move-right"}else{"move-left"},i),enabled,cx,move |this,_,cx|{
                        let mut ids:Vec<_>=this.gate.profiles.iter().filter(|p|!p.is_guest&&p.kind!="guest").map(|p|&p.id).collect();
                        ids.swap(order,if right{order+1}else{order-1});
                        this.request(Pending::Manage,json!({"action":"reorderProfiles","ids":ids,"returnToEdit":true}),cx);
                    }).rounded_full().p_1().text_color(theme::muted()).hover(|s|s.bg(theme::surface_3()).text_color(theme::text()))
                        .child(icon(if right{Icon::Right}else{Icon::Left},px(14.))));
                }
                entry = entry.child(arrows);
            }
            cards = cards.child(entry);
        }
        if if self.editing {
            self.gate.can_manage
        } else {
            self.gate.can_create
        } {
            cards = cards.child(self.card(self.gate.profiles.len(), None, view.width, window, cx));
        }
        let title = theme::clamp(26., view.width * 0.032, 40.);
        centered(view.height * 0.08)
            .child(crate::shell::logo(129., 36.).mb_8().flex_none())
            .child(
                div()
                    .text_size(title)
                    .line_height(title * 1.5)
                    .font_weight(FontWeight::BOLD)
                    .mb_2()
                    .child(if self.editing {
                        "Edit profiles"
                    } else {
                        "Who's watching?"
                    }),
            )
            .when(self.editing, |el| {
                el.child(
                    div()
                        .text_sm()
                        .line_height(px(20.))
                        .text_color(theme::muted())
                        .child("Select a profile to edit"),
                )
            })
            .when(!self.status.is_empty(), |el| el.child(self.error_text()))
            .when(self.gate.profiles.is_empty(), |el| {
                el.when_some(self.gate.load_error.as_ref(), |el, why| {
                    el.child(
                        div()
                            .my_8()
                            .max_w(px(576.))
                            .rounded_2xl()
                            .border_1()
                            .border_color(theme::hsla(theme::error()).opacity(0.30))
                            .bg(theme::hsla(theme::error()).opacity(0.10))
                            .px_5()
                            .py_4()
                            .text_center()
                            .text_sm()
                            .line_height(px(24.))
                            .child(
                                div()
                                    .font_weight(FontWeight::SEMIBOLD)
                                    .child("Could not load profiles."),
                            )
                            .child(why.clone()),
                    )
                })
            })
            .child(cards.mt_8())
            .when(self.editing && self.gate.profile_transfers, |el| {
                el.child(
                    self.button(
                        "Import Profile",
                        ButtonStyle::Outline,
                        true,
                        cx,
                        |this, _, cx| {
                            this.request(
                                Pending::Manage,
                                json!({"action":"importProfile","returnToEdit":true}),
                                cx,
                            )
                        },
                    )
                    .mt_8(),
                )
            })
            .when_some(self.gate.transfer_message.as_ref(), |el, msg| {
                el.child(
                    div()
                        .mt_3()
                        .text_xs()
                        .text_color(theme::muted())
                        .child(msg.clone()),
                )
            })
    }

    fn error_text(&self) -> Div {
        div()
            .text_sm()
            .line_height(px(20.))
            .text_color(theme::error())
            .child(self.status.clone())
    }

    fn recovery(&self, cx: &mut Context<Self>) -> Div {
        let mut body = div()
            .flex()
            .flex_col()
            .items_center()
            .gap_2()
            .max_w(px(384.))
            .w_full()
            .text_xs()
            .text_color(theme::muted());
        if matches!(self.page, Page::Pin(_)) {
            body = body.mt_6().text_center().child(self.button(
                "Forgot Owner PIN?",
                ButtonStyle::Link,
                true,
                cx,
                |this, _, cx| {
                    this.show_reset = !this.show_reset;
                    this.reset.update(cx, |f, cx| f.set_value("", cx));
                    cx.notify();
                },
            ));
            if !self.show_reset {
                return body;
            }
        }
        if !self.gate.owner_recovery {
            return body.child("Open LoomTV on the host computer and choose Forgot Owner PIN? on the Owner profile.");
        }
        body.child("This deletes the Owner’s viewing history and personal settings. Shared media and other profiles remain.")
            .child(div().w_full().rounded_lg().border_1().border_color(gpui::rgb(RED_900)).child(self.field(&self.reset,cx)))
            .child(self.button("Reset Owner profile",ButtonStyle::Danger,self.reset.read(cx).value()=="RESET",cx,|this,_,cx|{
                if this.reset.read(cx).value()=="RESET" && this.profile().is_some_and(|p|this.is_owner(p)) {
                    this.request(Pending::Reset,json!({"action":"resetOwnerProfile","confirmation":"RESET"}),cx);
                }
            }))
    }

    fn keypad(&self, i: usize, window: &Window, cx: &mut Context<Self>) -> Div {
        let p = &self.gate.profiles[i];
        let mut dots = div().my_6().flex().gap_3();
        for i in 0..4 {
            dots = dots.child(div().size_3().rounded_full().bg(if i < self.pin.len() {
                theme::text()
            } else {
                theme::surface_3()
            }));
        }
        let mut keys = div().w(px(192.)).flex().flex_wrap().gap_3();
        for key in [
            "1", "2", "3", "4", "5", "6", "7", "8", "9", "Back", "0", "Delete",
        ] {
            let numeric = key.len() == 1;
            keys = keys.child(
                self.control(
                    (
                        "keypad",
                        if numeric {
                            key.as_bytes()[0] as usize
                        } else if key == "Back" {
                            10
                        } else {
                            11
                        },
                    ),
                    true,
                    cx,
                    move |this, _, cx| this.unlock_key(key, cx),
                )
                .size(px(56.))
                .rounded_full()
                .flex_none()
                .flex()
                .items_center()
                .justify_center()
                .when(numeric, |el| {
                    el.bg(theme::surface_2())
                        .text_xl()
                        .font_weight(FontWeight::SEMIBOLD)
                        .hover(|s| s.bg(theme::surface_3()))
                })
                .when(!numeric, |el| el.text_xs().text_color(theme::muted()))
                .focus(|s| s.shadow(ring(theme::accent(), 4.)))
                .child(key),
            );
        }
        centered(window.viewport_size().height * 0.08)
            .child(div().size(px(112.)).mb_5().child(portrait(
                &p.avatar_key,
                &p.color_key,
                px(112.),
            )))
            .child(
                div()
                    .text_3xl()
                    .line_height(px(36.))
                    .font_weight(FontWeight::BOLD)
                    .child("Enter PIN"),
            )
            .child(
                div()
                    .mt_2()
                    .text_sm()
                    .line_height(px(20.))
                    .text_color(theme::muted())
                    .child(format!("Unlock {}", p.name)),
            )
            .child(dots)
            .child(keys)
            .when(!self.status.is_empty(), |el| {
                el.child(self.error_text().mt_5())
            })
            .when(self.is_owner(p), |el| el.child(self.recovery(cx)))
    }

    fn sign_in_form(&self, window: &Window, cx: &mut Context<Self>) -> Div {
        let (title, name, secret, submit, switch) = if self.invite {
            (
                "Open a shared library",
                "Invitation ID",
                "Invitation secret",
                "Open library",
                "Use a password",
            )
        } else {
            (
                "Sign in to Loom",
                "Username",
                "Password",
                "Sign in",
                "Use an invitation",
            )
        };
        let mut form = div()
            .w_full()
            .max_w(px(760.))
            .mt_6()
            .rounded_2xl()
            .border_1()
            .border_color(theme::border())
            .bg(theme::surface())
            .shadow_lg()
            .child(
                div()
                    .px_6()
                    .py_4()
                    .border_b_1()
                    .border_color(theme::border())
                    .font_weight(FontWeight::SEMIBOLD)
                    .child(if self.invite {
                        "Library invitation"
                    } else {
                        "Server account"
                    }),
            );
        let mut fields = div()
            .p_6()
            .flex()
            .flex_col()
            .gap_4()
            .child(labeled(name, self.field(&self.name, cx)))
            .child(labeled(secret, self.field(&self.secret, cx)));
        if !self.status.is_empty() {
            fields = fields.child(self.error_text());
        }
        fields = fields.child(
            self.button(
                if self.pending.is_some() {
                    "Connecting…"
                } else {
                    submit
                },
                ButtonStyle::Primary,
                !self.secret.read(cx).value().is_empty()
                    && (!self.invite || !self.name.read(cx).value().trim().is_empty()),
                cx,
                |this, _, cx| this.sign_in(cx),
            )
            .h_12()
            .rounded_xl()
            .font_weight(FontWeight::SEMIBOLD),
        );
        form = form.child(fields).child(
            div()
                .px_6()
                .py_4()
                .border_t_1()
                .border_color(theme::border())
                .flex()
                .child(
                    self.button(switch, ButtonStyle::Link, true, cx, |this, w, cx| {
                        this.invite = !this.invite;
                        this.status.clear();
                        let (name, secret) = if this.invite {
                            ("Invitation ID", "Invitation secret")
                        } else {
                            ("Username", "Password")
                        };
                        this.name
                            .update(cx, |f, cx| *f = TextField::new("", name, cx));
                        this.secret
                            .update(cx, |f, cx| *f = TextField::new("", secret, cx).masked());
                        this.name.read(cx).focus_handle(cx).focus(w);
                        cx.notify();
                    })
                    .text_sm()
                    .text_color(theme::accent()),
                )
                .justify_between()
                .child(self.button(
                    "More account options",
                    ButtonStyle::Link,
                    true,
                    cx,
                    |_, _, cx| cx.emit(Action::Viewer),
                )),
        );
        centered(px(40.))
            .pt(px(64.))
            .child(crate::shell::logo(129., 36.).mb_4())
            .child(
                div()
                    .text_size(if window.viewport_size().width >= px(640.) {
                        px(30.)
                    } else {
                        px(24.)
                    })
                    .font_weight(FontWeight::BOLD)
                    .child(title),
            )
            .child(
                div()
                    .mt_2()
                    .text_sm()
                    .text_color(theme::muted())
                    .child(if self.invite {
                        "Enter the invitation ID and secret from your host."
                    } else {
                        "Connect to your Loom Media Server."
                    }),
            )
            .child(form)
    }

    fn toggle(
        &self,
        label: &'static str,
        detail: Option<&'static str>,
        checked: bool,
        cx: &mut Context<Self>,
        action: impl Fn(&mut Self, &mut Window, &mut Context<Self>) + 'static,
    ) -> Stateful<Div> {
        self.control(label, true, cx, action)
            .w_full()
            .flex()
            .gap_3()
            .items_center()
            .justify_between()
            .rounded_lg()
            .child(
                div()
                    .flex_1()
                    .flex()
                    .flex_col()
                    .child(div().text_sm().font_weight(FontWeight::MEDIUM).child(label))
                    .when_some(detail, |el, text| {
                        el.child(div().text_xs().text_color(theme::muted()).child(text))
                    }),
            )
            .child(check_box(checked))
    }

    fn limits_panel(&self, cx: &mut Context<Self>) -> Div {
        let limits = &self.draft.limits;
        let country = COUNTRIES
            .iter()
            .find(|(code, _)| *code == limits.country)
            .map_or(limits.country.as_str(), |v| v.1)
            .to_owned();
        let age = limits
            .maximum_age
            .map(age_label)
            .unwrap_or_else(|| "Choose".into());
        let mut row = div().flex().gap_3();
        for (menu, caption, value) in [
            (Menu::Country, "Rating country", country),
            (Menu::Age, "Maximum age", age),
        ] {
            row = row.child(
                div()
                    .min_w_0()
                    .flex_1()
                    .flex()
                    .flex_col()
                    .gap_1()
                    .child(div().text_xs().text_color(theme::muted()).child(caption))
                    .child(
                        self.control(caption, true, cx, move |this, _, cx| {
                            this.draft.menu = if this.draft.menu == Some(menu) {
                                None
                            } else {
                                Some(menu)
                            };
                            cx.notify();
                        })
                        .flex()
                        .items_center()
                        .justify_between()
                        .gap_1()
                        .p_2()
                        .rounded_md()
                        .bg(theme::surface_2())
                        .text_sm()
                        .child(value)
                        .child(icon(Icon::Down, px(12.))),
                    ),
            );
        }
        let mut panel = div()
            .rounded_lg()
            .border_1()
            .border_color(theme::surface_3())
            .p_3()
            .flex()
            .flex_col()
            .gap_3()
            .child(row);
        if let Some(menu) = self.draft.menu {
            let mut choices = div().flex().flex_wrap().gap_1();
            if menu == Menu::Country {
                for (key, name) in COUNTRIES {
                    choices = choices.child(self.button(
                        name,
                        if key == limits.country {
                            ButtonStyle::Primary
                        } else {
                            ButtonStyle::Outline
                        },
                        true,
                        cx,
                        move |this, w, cx| {
                            this.draft.limits.country = key.to_owned();
                            this.draft.menu = None;
                            this.nav.handle(&"Rating country".into(), cx).focus(w);
                            cx.notify();
                        },
                    ));
                }
            } else {
                for age in AGES {
                    choices = choices.child(
                        self.control(("age", age as usize), true, cx, move |this, w, cx| {
                            this.draft.limits.maximum_age = Some(age);
                            this.draft.menu = None;
                            this.nav.handle(&"Maximum age".into(), cx).focus(w);
                            cx.notify();
                        })
                        .rounded_md()
                        .p_2()
                        .text_sm()
                        .bg(if Some(age) == limits.maximum_age {
                            theme::active_bg()
                        } else {
                            theme::surface_2()
                        })
                        .child(age_label(age)),
                    );
                }
            }
            panel = panel.child(choices);
        }
        panel = panel.child(self.toggle(
            "Allow unrated content",
            None,
            limits.allow_unrated,
            cx,
            |this, _, cx| {
                this.draft.limits.allow_unrated = !this.draft.limits.allow_unrated;
                cx.notify();
            },
        ));
        if !self.gate.folders.is_empty() {
            let mut folders = div()
                .pt_3()
                .border_t_1()
                .border_color(theme::surface_3())
                .flex()
                .flex_col()
                .gap_2()
                .child(caption("LIBRARY ACCESS"))
                .child(self.toggle(
                    "All library folders",
                    None,
                    limits.allowed_root_ids.is_none(),
                    cx,
                    |this, _, cx| {
                        this.draft.limits.allowed_root_ids = None;
                        cx.notify();
                    },
                ));
            let mut list = div()
                .id("profile-folder-list")
                .max_h(px(112.))
                .overflow_y_scroll().restrict_scroll_axis()
                .flex()
                .flex_col()
                .gap_1();
            for (i, folder) in self.gate.folders.iter().enumerate() {
                let checked = limits
                    .allowed_root_ids
                    .as_ref()
                    .is_none_or(|ids| ids.contains(&folder.id));
                list = list.child(
                    self.control(("folder", i), true, cx, move |this, _, cx| {
                        let id = &this.gate.folders[i].id;
                        let ids = this.draft.limits.allowed_root_ids.get_or_insert_with(|| {
                            this.gate.folders.iter().map(|f| f.id.clone()).collect()
                        });
                        if let Some(pos) = ids.iter().position(|value| value == id) {
                            ids.remove(pos);
                        } else {
                            ids.push(id.clone());
                        }
                        cx.notify();
                    })
                    .flex()
                    .items_center()
                    .gap_2()
                    .text_xs()
                    .text_color(theme::muted())
                    .child(check_box(checked))
                    .child(folder.name.clone()),
                );
            }
            folders = folders.child(list);
            panel = panel.child(folders);
        }
        panel
    }

    fn edit_digits(&self, cx: &mut Context<Self>) -> Div {
        let has_pin = self.profile().is_some_and(|p| p.has_pin);
        let mut digits = div().flex().gap(px(10.));
        for i in 0..4 {
            let handle = self.nav.handle(&ElementId::named_usize("pin-box", i), cx);
            digits = digits.child(
                self.control(("pin-box", i), true, cx, move |_, w, _| handle.focus(w))
                    .size_12()
                    .rounded_lg()
                    .border_1()
                    .border_color(theme::surface_3())
                    .bg(theme::surface_2())
                    .flex()
                    .items_center()
                    .justify_center()
                    .text_xl()
                    .font_weight(FontWeight::SEMIBOLD)
                    .focus(|s| {
                        s.border_color(theme::accent())
                            .shadow(ring(theme::accent_alpha(0.25), 2.))
                    })
                    .child(
                        self.pin
                            .as_bytes()
                            .get(i)
                            .map(|v| char::from(*v).to_string())
                            .unwrap_or_default(),
                    ),
            );
        }
        let mut field = labeled(if has_pin { "CHANGE PIN" } else { "PROFILE PIN" }, digits).child(
            div()
                .text_xs()
                .text_color(theme::muted())
                .child(if has_pin {
                    "Leave all four boxes empty to keep the current PIN."
                } else {
                    "Optional"
                }),
        );
        if has_pin {
            field = field.child(
                div().flex().child(
                    self.button(
                        if self.draft.remove_pin {
                            "PIN will be removed when saved"
                        } else {
                            "Remove PIN"
                        },
                        ButtonStyle::Link,
                        true,
                        cx,
                        |this, _, cx| {
                            this.pin.clear();
                            this.draft.remove_pin = true;
                            cx.notify();
                        },
                    )
                    .hover(|s| s.text_color(theme::error())),
                ),
            );
        }
        field
    }

    fn choose_image(&mut self, cx: &mut Context<Self>) {
        let dialog = cx.prompt_for_paths(gpui::PathPromptOptions {
            files: true,
            directories: false,
            multiple: false,
            prompt: Some("Choose profile image".into()),
        });
        self.status.clear();
        self.pending = Some(Pending::Upload);
        cx.notify();
        cx.spawn(async move |this, cx| {
            let outcome = match dialog.await {
                Ok(Ok(Some(paths))) => match paths.into_iter().next() {
                    Some(path) => Some(
                        cx.background_executor()
                            .spawn(async move { profile_avatar::prepare_upload(path) })
                            .await,
                    ),
                    None => None,
                },
                Ok(Ok(None)) => None,
                _ => Some(Err(anyhow::anyhow!("Could not open the image picker."))),
            };
            let _ = this.update(cx, |this, cx| {
                this.pending = None;
                match outcome {
                    Some(Ok(image)) => this.draft.avatar = image,
                    Some(Err(err)) => this.status = err.to_string(),
                    None => {}
                }
                cx.notify();
            });
        })
        .detach();
    }

    fn editor(&self, index: Option<usize>, window: &Window, cx: &mut Context<Self>) -> Div {
        let view = window.viewport_size();
        let wide = view.width >= px(768.);
        let field_w = (view.width - px(64.)).clamp(px(0.), px(360.));
        let size = (field_w - px(24.)) * 0.25;
        let d = &self.draft;
        let profile = index.map(|i| &self.gate.profiles[i]);
        let owner = profile.is_some_and(|p| self.is_owner(p));
        let remote_new = index.is_none() && self.gate.remote_create;
        let mut avatars = div().flex().flex_col().gap_2();
        for (r, row) in AVATARS.chunks_exact(4).enumerate() {
            let mut choices = div().flex().gap_2();
            for (c, &key) in row.iter().enumerate() {
                let i = r * 4 + c;
                let hot = self.hovered == Some(i)
                    || (self.keyboard_focus && self.nav.handle(&key.into(), cx).is_focused(window));
                let circle = div()
                    .flex_none()
                    .rounded_full()
                    .when(d.avatar == key || hot, |el| {
                        el.shadow(ring(
                            if d.avatar == key {
                                theme::accent()
                            } else {
                                theme::muted()
                            },
                            2.,
                        ))
                    })
                    .child(portrait(&key.into(), &d.color, size));
                let button = self
                    .control(key, true, cx, move |this, _, cx| {
                        this.draft.avatar = key.into();
                        cx.notify();
                    })
                    .size(size)
                    .rounded_full()
                    .flex()
                    .items_center()
                    .justify_center()
                    .child(self.scale_circle(i, circle, size, 0.05, hot));
                choices = choices.child(self.watch_hover(button, i, cx));
            }
            avatars = avatars.child(choices);
        }
        if self.gate.avatar_uploads && !remote_new {
            avatars = avatars.child(
                self.button(
                    if d.avatar.starts_with("data:image/") {
                        "Change uploaded image"
                    } else {
                        "Upload your own image"
                    },
                    ButtonStyle::Outline,
                    true,
                    cx,
                    |this, _, cx| this.choose_image(cx),
                )
                .mt_2()
                .h_10(),
            );
        }
        let mut colors = div().flex().flex_wrap().gap_2();
        for (i, (key, hex)) in COLORS.into_iter().enumerate() {
            let i = AVATARS.len() + i;
            let selected = d.color == key;
            let hot = self.hovered == Some(i)
                || (self.keyboard_focus && self.nav.handle(&key.into(), cx).is_focused(window));
            let circle = div()
                .rounded_full()
                .flex_none()
                .flex()
                .items_center()
                .justify_center()
                .bg(gpui::Rgba::try_from(hex).expect("profile color preset"))
                .when(hot, |el| el.shadow(ring(theme::muted(), 2.)))
                .when(selected, |el| {
                    el.shadow(vec![outline(theme::bg(), 2.), outline(theme::text(), 4.)])
                        .child(icon(Icon::Check, px(16.)))
                });
            let button = self
                .control(key, true, cx, move |this, _, cx| {
                    this.draft.color = key.into();
                    cx.notify();
                })
                .size_8()
                .rounded_full()
                .flex()
                .items_center()
                .justify_center()
                .child(self.scale_circle(i, circle, px(32.), 0.10, hot));
            colors = colors.child(self.watch_hover(button, i, cx));
        }
        let mut fields = div()
            .w_full()
            .max_w(px(360.))
            .flex()
            .flex_col()
            .gap_5()
            .child(
                div()
                    .text_2xl()
                    .line_height(px(32.))
                    .font_weight(FontWeight::BOLD)
                    .child(if index.is_none() {
                        "Add profile"
                    } else {
                        "Edit profile"
                    }),
            )
            .child(labeled("PROFILE NAME", self.field(&self.name, cx)))
            .child(labeled("AVATAR", avatars))
            .child(labeled("COLOR", colors));
        if !owner && !remote_new {
            fields = fields.child(
                self.toggle(
                    "Kids profile",
                    Some("Only content within the selected maturity level is available."),
                    d.kid,
                    cx,
                    |this, _, cx| {
                        this.draft.kid = !this.draft.kid;
                        if this.draft.kid
                            && this.draft.limits.maximum_age.is_none()
                            && this.page == Page::Editor(None)
                            && !this.gate.extended_editor
                        {
                            this.draft.limits.maximum_age = Some(12);
                        }
                        this.draft.menu = None;
                        cx.notify();
                    },
                )
                .border_1()
                .border_color(theme::surface_3())
                .px_3()
                .py(px(10.)),
            );
        }
        if self.pending == Some(Pending::LoadLimits) {
            fields = fields.child(
                div()
                    .text_sm()
                    .text_color(theme::muted())
                    .child("Loading limits…"),
            );
        } else if d.kid {
            fields = fields.child(self.limits_panel(cx));
            if profile.is_some_and(|p| p.kid()) && d.original_limits.is_none() {
                fields = fields.child(self.button(
                    "Retry loading limits",
                    ButtonStyle::Outline,
                    true,
                    cx,
                    |this, _, cx| {
                        if let Some(p) = this.profile() {
                            this.request(
                                Pending::LoadLimits,
                                json!({"action":"loadLimits","id":p.id}),
                                cx,
                            );
                        }
                    },
                ));
            }
        }
        if !remote_new {
            fields = fields.child(self.edit_digits(cx));
        }
        if let Some(auto) = self.gate.automatic_sign_in
            && profile.is_some_and(|p| self.gate.current_id.as_ref() == Some(&p.id) && !p.has_pin)
        {
            fields = fields.child(
                self.toggle(
                    "Automatically sign in on this device",
                    None,
                    auto,
                    cx,
                    move |this, _, cx| {
                        this.request(
                            Pending::Manage,
                            json!({"action":"automaticProfileSignIn","enabled":!auto}),
                            cx,
                        );
                    },
                )
                .border_1()
                .border_color(theme::surface_3())
                .p_3(),
            );
        }
        if !self.status.is_empty() {
            fields = fields.child(self.error_text());
        }
        if self.gate.profile_transfers
            && let Some(i) = index
        {
            fields=fields.child(div().flex().child(self.button("Export Profile",ButtonStyle::Link,true,cx,move|this,_,cx|{
                this.request(Pending::Manage,json!({"action":"exportProfile","id":this.gate.profiles[i].id,"returnToEdit":true}),cx);
            })));
        }
        if self.gate.extended_editor && index.is_some() && !owner {
            let mut remove = div()
                .mt_4()
                .pt_4()
                .border_t_1()
                .border_color(theme::surface_3())
                .flex()
                .flex_col()
                .items_start()
                .gap_2();
            if d.confirm_delete {
                remove=remove.child(div().text_sm().text_color(theme::muted()).child(format!("Deleting {} permanently removes their watch history and playback preferences. The shared library is not affected.",self.original_name().unwrap_or(""))))
                    .child(div().flex().gap_3().child(self.button("Delete permanently",ButtonStyle::Danger,true,cx,|this,_,cx|{
                        if this.draft.confirm_delete && let Some(p)=this.profile() && !this.is_owner(p) {
                            this.request(Pending::Manage,json!({"action":"deleteProfile","id":p.id,"returnToEdit":true}),cx);
                        }
                    })).child(self.button("Keep profile",ButtonStyle::Link,true,cx,|this,_,cx|{this.draft.confirm_delete=false;cx.notify();})));
            } else {
                remove = remove.child(
                    self.button(
                        "Delete profile",
                        ButtonStyle::Link,
                        true,
                        cx,
                        |this, _, cx| {
                            this.draft.confirm_delete = true;
                            cx.notify();
                        },
                    )
                    .text_sm(),
                );
            }
            fields = fields.child(remove);
        }
        if owner && profile.is_some_and(|p| p.has_pin) {
            fields = fields.child(self.recovery(cx));
        }
        let preview = theme::clamp(140., view.width * 0.22, 240.);
        let image = div()
            .size(preview)
            .flex_none()
            .child(portrait(&d.avatar, &d.color, preview));
        let row = div().w_full().max_w(px(720.)).flex().gap_10();
        centered(view.height * 0.06).child(if wide {
            row.items_start()
                .justify_between()
                .child(fields)
                .child(image)
        } else {
            row.flex_col().items_center().child(image).child(fields)
        })
    }

    fn key(&mut self, event: &KeyDownEvent, window: &mut Window, cx: &mut Context<Self>) {
        let stroke = &event.keystroke;
        let key = stroke.key.as_str();
        self.keyboard_focus = true;
        if self.name.read(cx).is_composing()
            || self.secret.read(cx).is_composing()
            || self.reset.read(cx).is_composing()
        {
            return;
        }
        let field = [&self.name, &self.secret, &self.reset]
            .iter()
            .any(|f| f.read(cx).focus_handle(cx).is_focused(window));
        let digit_box = if matches!(self.page, Page::Editor(_)) {
            (0..4).find(|i| {
                self.nav
                    .handles
                    .borrow()
                    .get(&ElementId::named_usize("pin-box", *i))
                    .is_some_and(|h| h.is_focused(window))
            })
        } else {
            None
        };
        let modified = stroke.modifiers.control
            || stroke.modifiers.platform
            || stroke.modifiers.alt
            || stroke.modifiers.function;
        if self.pending.is_some() {
            cx.stop_propagation();
            window.prevent_default();
            return;
        }
        if digit_box.is_some()
            && key == "v"
            && (stroke.modifiers.platform || stroke.modifiers.control)
        {
            if let Some(text) = cx.read_from_clipboard().and_then(|item| item.text()) {
                let pasted: String = text.chars().filter(char::is_ascii_digit).take(4).collect();
                if !pasted.is_empty() {
                    self.pin = pasted;
                    self.draft.remove_pin = false;
                    self.nav
                        .handle(&ElementId::named_usize("pin-box", self.pin.len() - 1), cx)
                        .focus(window);
                }
            }
        } else if modified {
            return;
        } else if key == "escape" {
            self.back(cx);
        } else if key == "tab" {
            self.nav
                .move_focus(key, stroke.modifiers.shift, &self.scroll, window);
        } else if field {
            if key == "enter" && self.page == Page::SignIn {
                self.sign_in(cx);
            } else {
                return;
            }
        } else if let Some(i) = digit_box
            && (matches!(key, "backspace" | "delete" | "left" | "right")
                || (key.len() == 1 && key.as_bytes()[0].is_ascii_digit()))
        {
            let next = match key {
                "left" => i.saturating_sub(1),
                "right" => (i + 1).min(3),
                "backspace" | "delete" => {
                    let target = if i < self.pin.len() {
                        i
                    } else {
                        self.pin.len().saturating_sub(1)
                    };
                    self.pin.truncate(target);
                    self.draft.remove_pin = false;
                    target
                }
                _ => {
                    let pos = i.min(self.pin.len());
                    let end = (pos + 1).min(self.pin.len());
                    self.pin.replace_range(pos..end, key);
                    self.draft.remove_pin = false;
                    (pos + 1).min(3)
                }
            };
            self.nav
                .handle(&ElementId::named_usize("pin-box", next), cx)
                .focus(window);
        } else if matches!(key, "left" | "right" | "up" | "down") {
            self.nav.move_focus(key, false, &self.scroll, window);
        } else if matches!(self.page, Page::Pin(_))
            && (key == "backspace" || (key.len() == 1 && key.as_bytes()[0].is_ascii_digit()))
        {
            self.unlock_key(if key == "backspace" { "Delete" } else { key }, cx);
        } else {
            return;
        }
        cx.stop_propagation();
        window.prevent_default();
        cx.notify();
    }
}

impl Render for Accounts {
    fn render(&mut self, window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        self.nav.visible.borrow_mut().clear();
        if self.focus_on_open {
            self.focus_on_open = false;
            let target = match self.page {
                Page::Editor(_) | Page::SignIn => self.name.read(cx).focus_handle(cx),
                Page::Picker if self.gate.restore_id.is_some() => self
                    .gate
                    .profiles
                    .iter()
                    .position(|p| Some(&p.id) == self.gate.restore_id.as_ref())
                    .map(|i| {
                        self.nav
                            .handle(&ElementId::named_usize("profile-card", i), cx)
                    })
                    .unwrap_or_else(|| self.root.clone()),
                _ => self.root.clone(),
            };
            target.focus(window);
        }
        let mut page = div()
            .w_full()
            .min_h(window.viewport_size().height)
            .flex_none()
            .flex()
            .flex_col();
        if self.page != Page::SignIn {
            page = page.child(self.header(cx));
        }
        let body = match self.page {
            Page::SignIn => self.sign_in_form(window, cx),
            Page::Picker => self.picker(window, cx),
            Page::Pin(i) => self.keypad(i, window, cx),
            Page::Editor(i) => self.editor(i, window, cx),
        };
        div()
            .id("account")
            .track_focus(&self.root)
            .tab_group()
            .flex_1()
            .min_h_0()
            .w_full()
            .bg(theme::bg())
            .text_color(theme::text())
            .text_base()
            .line_height(px(24.))
            .overflow_y_scroll().restrict_scroll_axis()
            .track_scroll(&self.scroll)
            .on_any_mouse_down(cx.listener(|this, _, _, cx| {
                if this.keyboard_focus {
                    this.keyboard_focus = false;
                    cx.notify();
                }
            }))
            .capture_key_down(cx.listener(Self::key))
            .child(page.child(body))
    }
}

fn centered(bottom: Pixels) -> Div {
    div()
        .w_full()
        .flex_grow()
        .flex_shrink_0()
        .px_8()
        .pb(bottom)
        .flex()
        .flex_col()
        .items_center()
        .justify_center()
}
fn caption(text: &'static str) -> Div {
    div()
        .text_xs()
        .line_height(px(16.))
        .font_weight(FontWeight::SEMIBOLD)
        .text_color(theme::muted())
        .child(text)
}
fn labeled(text: &'static str, field: impl IntoElement) -> Div {
    div()
        .w_full()
        .flex()
        .flex_col()
        .gap(px(6.))
        .child(caption(text))
        .child(field)
}
fn portrait(avatar: &SharedString, color: &str, logical_size: Pixels) -> impl IntoElement {
    img(profile_avatar::shared_image_sized(
        avatar,
        color,
        (f32::from(logical_size) * 2.).round() as u32,
    ))
    .size_full()
    .rounded_full()
    .object_fit(ObjectFit::Cover)
}
fn outline(color: gpui::Rgba, spread: f32) -> BoxShadow {
    BoxShadow {
        color: color.into(),
        offset: Default::default(),
        blur_radius: px(0.),
        spread_radius: px(spread),
    }
}
fn ring(color: gpui::Rgba, spread: f32) -> Vec<BoxShadow> {
    vec![outline(color, spread)]
}
fn pill(label: &'static str, active: bool) -> Div {
    div()
        .rounded_full()
        .px_2()
        .py(px(2.))
        .text_size(px(10.))
        .line_height(px(15.))
        .font_weight(FontWeight::BOLD)
        .bg(if active {
            theme::accent()
        } else {
            theme::surface_3()
        })
        .text_color(if active {
            theme::accent_foreground()
        } else {
            theme::muted()
        })
        .child(label)
}
fn check_box(checked: bool) -> Div {
    div()
        .size_4()
        .flex_none()
        .rounded_sm()
        .border_1()
        .border_color(if checked {
            theme::accent()
        } else {
            theme::faint()
        })
        .flex()
        .items_center()
        .justify_center()
        .when(checked, |el| {
            el.bg(theme::accent())
                .text_color(theme::accent_foreground())
                .child(icon(Icon::Check, px(13.)))
        })
}
fn age_label(age: u8) -> String {
    if age == 0 {
        "All ages".into()
    } else {
        format!("{age} and under")
    }
}

#[derive(Clone, Copy)]
enum Icon {
    Left,
    Right,
    Down,
    Check,
    Plus,
    Lock,
    Pencil,
}
fn icon(icon: Icon, extent: Pixels) -> impl IntoElement {
    canvas(
        |_, _, _| (),
        move |bounds, _, window, _| {
            let scale = bounds.size.width / 24.;
            let p = |x: f32, y: f32| bounds.origin + point(scale * x, scale * y);
            let mut path = PathBuilder::stroke(scale * 2.);
            match icon {
                Icon::Left | Icon::Right => {
                    let (a, b) = if matches!(icon, Icon::Left) {
                        (5., 19.)
                    } else {
                        (19., 5.)
                    };
                    path.move_to(p(b, 12.));
                    path.line_to(p(a, 12.));
                    path.move_to(p(12., 5.));
                    path.line_to(p(a, 12.));
                    path.line_to(p(12., 19.));
                }
                Icon::Down => {
                    path.move_to(p(6., 9.));
                    path.line_to(p(12., 15.));
                    path.line_to(p(18., 9.));
                }
                Icon::Check => {
                    path.move_to(p(4., 12.));
                    path.line_to(p(9., 17.));
                    path.line_to(p(20., 6.));
                }
                Icon::Plus => {
                    path.move_to(p(5., 12.));
                    path.line_to(p(19., 12.));
                    path.move_to(p(12., 5.));
                    path.line_to(p(12., 19.));
                }
                Icon::Pencil => {
                    path.move_to(p(3., 21.));
                    path.line_to(p(4.5, 15.5));
                    path.line_to(p(16.5, 3.5));
                    path.curve_to(p(20.5, 7.5), p(22., 2.));
                    path.line_to(p(8.5, 19.5));
                    path.close();
                    path.move_to(p(14., 6.));
                    path.line_to(p(18., 10.));
                }
                Icon::Lock => {
                    path.move_to(p(7., 10.));
                    path.line_to(p(7., 7.));
                    path.cubic_bezier_to(p(17., 7.), p(7., 0.4), p(17., 0.4));
                    path.line_to(p(17., 10.));
                    path.move_to(p(5., 10.));
                    path.line_to(p(19., 10.));
                    path.curve_to(p(21., 12.), p(21., 10.));
                    path.line_to(p(21., 20.));
                    path.curve_to(p(19., 22.), p(21., 22.));
                    path.line_to(p(5., 22.));
                    path.curve_to(p(3., 20.), p(3., 22.));
                    path.line_to(p(3., 12.));
                    path.curve_to(p(5., 10.), p(3., 10.));
                    path.close();
                }
            }
            if let Ok(path) = path.build() {
                window.paint_path(path, window.text_style().color);
            }
        },
    )
    .size(extent)
    .flex_none()
}
