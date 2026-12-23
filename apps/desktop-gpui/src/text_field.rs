use crate::{menus, shell, theme};
use std::ops::Range;

use gpui::{
    App, Bounds, ClipboardItem, Context, ElementInputHandler, EntityInputHandler, FocusHandle,
    Focusable, KeyDownEvent, MouseButton, Pixels, Point, ShapedLine, SharedString, TextRun,
    UTF16Selection, UnderlineStyle, Window, canvas, div, fill, point, prelude::*, px, size,
};

#[derive(Clone, Copy, PartialEq)]
enum FieldStyle {
    Form,
    Search,
    Palette,
}

struct Edit {
    start: usize,
    removed: String,
    inserted: String,
    selection: (usize, usize),
}

pub(crate) struct TextField {
    placeholder: SharedString,
    style: FieldStyle,
    undo: std::collections::VecDeque<Edit>,
    redo: Vec<Edit>,
    masked: bool,
    focus: FocusHandle,
    text: String,
    anchor: usize,
    caret: usize,
    marked: Option<Range<usize>>,
    last_line: Option<(Bounds<Pixels>, ShapedLine, Pixels)>,
    dragging: bool,
}

impl TextField {
    pub(crate) fn new(
        value: impl Into<String>,
        placeholder: impl Into<SharedString>,
        cx: &mut Context<Self>,
    ) -> Self {
        let text = value.into().replace(['\n', '\r'], " ");
        let end = text.len();
        Self {
            placeholder: placeholder.into(),
            style: FieldStyle::Form,
            undo: Default::default(),
            redo: Vec::new(),
            masked: false,
            focus: cx.focus_handle().tab_stop(true),
            text,
            anchor: end,
            caret: end,
            marked: None,
            last_line: None,
            dragging: false,
        }
    }

    pub(crate) fn search(cx: &mut Context<Self>) -> Self {
        Self {
            style: FieldStyle::Search,
            ..Self::new("", "Search library", cx)
        }
    }

    pub(crate) fn palette(label: &'static str, cx: &mut Context<Self>) -> Self {
        Self {
            style: FieldStyle::Palette,
            ..Self::new("", label, cx)
        }
    }

    pub(crate) fn masked(mut self) -> Self {
        self.masked = true;
        self
    }

    pub(crate) fn value(&self) -> &str {
        &self.text
    }

    pub(crate) fn set_value(&mut self, value: impl AsRef<str>, cx: &mut Context<Self>) {
        self.apply(
            0..self.text.len(),
            &value.as_ref().replace(['\n', '\r'], " "),
            cx,
        );
        self.undo.clear();
        self.redo.clear();
    }

    pub(crate) fn is_composing(&self) -> bool {
        self.marked.is_some()
    }

    fn selection(&self) -> Range<usize> {
        self.anchor.min(self.caret)..self.anchor.max(self.caret)
    }

    pub(crate) fn select_all(&mut self, cx: &mut Context<Self>) {
        self.anchor = 0;
        self.caret = self.text.len();
        cx.notify();
    }

    fn clear(&mut self, cx: &mut Context<Self>) {
        self.replace(0..self.text.len(), "", cx);
    }

    fn replace(&mut self, range: Range<usize>, text: &str, cx: &mut Context<Self>) {
        let text = text.replace(['\n', '\r'], " ");
        if self.text[range.clone()] != text {
            if self.undo.len() == 64 {
                self.undo.pop_front();
            }
            self.undo.push_back(Edit {
                start: range.start,
                removed: self.text[range.clone()].to_owned(),
                inserted: text.clone(),
                selection: (self.anchor, self.caret),
            });
            self.redo.clear();
        }
        self.apply(range, &text, cx);
    }

    fn apply(&mut self, range: Range<usize>, text: &str, cx: &mut Context<Self>) {
        let start = range.start;
        self.text.replace_range(range, text);
        self.caret = start + text.len();
        self.anchor = self.caret;
        self.marked = None;
        cx.notify();
    }

    fn undo(&mut self, cx: &mut Context<Self>) {
        if self.is_composing() {
            return;
        }
        if let Some(edit) = self.undo.pop_back() {
            self.apply(
                edit.start..edit.start + edit.inserted.len(),
                &edit.removed,
                cx,
            );
            (self.anchor, self.caret) = edit.selection;
            self.redo.push(edit);
        }
    }
    fn redo(&mut self, cx: &mut Context<Self>) {
        if self.is_composing() {
            return;
        }
        if let Some(edit) = self.redo.pop() {
            self.apply(
                edit.start..edit.start + edit.removed.len(),
                &edit.inserted,
                cx,
            );
            self.undo.push_back(edit);
        }
    }
    fn copy(&mut self, cut: bool, cx: &mut Context<Self>) {
        let range = self.selection();
        if !self.masked && !self.is_composing() && !range.is_empty() {
            cx.write_to_clipboard(ClipboardItem::new_string(
                self.text[range.clone()].to_owned(),
            ));
            if cut {
                self.replace(range, "", cx);
            }
        }
    }
    fn paste(&mut self, cx: &mut Context<Self>) {
        if !self.is_composing()
            && let Some(text) = cx.read_from_clipboard().and_then(|item| item.text())
        {
            self.replace(self.selection(), &text, cx);
        }
    }

    fn edit_range(&self, range: Option<Range<usize>>) -> Range<usize> {
        range
            .map(|range| self.byte_index_from_utf16(range))
            .or_else(|| self.marked.clone())
            .unwrap_or_else(|| self.selection())
    }

    fn byte_index_from_utf16(&self, range: Range<usize>) -> Range<usize> {
        byte_offset(&self.text, range.start)..byte_offset(&self.text, range.end)
    }

    fn as_utf16(&self, range: Range<usize>) -> Range<usize> {
        self.text[..range.start].encode_utf16().count()
            ..self.text[..range.end].encode_utf16().count()
    }

    fn previous(&self, index: usize) -> usize {
        self.text[..index]
            .char_indices()
            .next_back()
            .map_or(0, |(index, _)| index)
    }

    fn next(&self, index: usize) -> usize {
        self.text[index..]
            .chars()
            .next()
            .map_or(index, |ch| index + ch.len_utf8())
    }

    fn key(&mut self, event: &KeyDownEvent, _window: &mut Window, cx: &mut Context<Self>) {
        let key = &event.keystroke;
        if self.marked.is_some() {
            return;
        }
        let range = self.selection();
        if key.modifiers.secondary() {
            match key.key.as_str() {
                "a" => self.select_all(cx),
                "c" | "x" => self.copy(key.key == "x", cx),
                "v" => self.paste(cx),
                "z" if key.modifiers.shift => self.redo(cx),
                "z" => self.undo(cx),
                "left" | "right" => {
                    self.caret = if key.key == "left" {
                        0
                    } else {
                        self.text.len()
                    };
                    if !key.modifiers.shift {
                        self.anchor = self.caret;
                    }
                    cx.notify();
                }
                _ => return,
            }
        } else {
            match key.key.as_str() {
                "left" | "right" | "home" | "end" => {
                    self.caret = match key.key.as_str() {
                        "home" => 0,
                        "end" => self.text.len(),
                        "left" if !key.modifiers.shift && !range.is_empty() => range.start,
                        "right" if !key.modifiers.shift && !range.is_empty() => range.end,
                        "left" => self.previous(self.caret),
                        _ => self.next(self.caret),
                    };
                    if !key.modifiers.shift {
                        self.anchor = self.caret;
                    }
                    cx.notify();
                }
                "backspace" | "delete" => {
                    let range = if !range.is_empty() {
                        range
                    } else if key.key == "backspace" {
                        self.previous(self.caret)..self.caret
                    } else {
                        self.caret..self.next(self.caret)
                    };
                    self.replace(range, "", cx);
                }
                "escape" if self.style != FieldStyle::Palette && !self.text.is_empty() => {
                    self.clear(cx)
                }
                _ => return,
            }
        }
        cx.stop_propagation();
    }

    fn index_at(&self, position: Point<Pixels>) -> usize {
        if self.text.is_empty() {
            return 0;
        }
        self.last_line
            .as_ref()
            .map_or(self.text.len(), |(bounds, line, offset)| {
                self.text.floor_char_boundary(
                    line.closest_index_for_x(position.x - bounds.left() + *offset)
                        .min(self.text.len()),
                )
            })
    }
}

fn byte_offset(text: &str, mut offset: usize) -> usize {
    for (index, ch) in text.char_indices() {
        if offset == 0 {
            return index;
        }
        offset = offset.saturating_sub(ch.len_utf16());
    }
    text.len()
}

impl EntityInputHandler for TextField {
    fn text_for_range(
        &mut self,
        range: Range<usize>,
        actual: &mut Option<Range<usize>>,
        _: &mut Window,
        _: &mut Context<Self>,
    ) -> Option<String> {
        let range = self.byte_index_from_utf16(range);
        *actual = Some(self.as_utf16(range.clone()));
        Some(if self.masked {
            "*".repeat(self.text[range].encode_utf16().count())
        } else {
            self.text[range].to_owned()
        })
    }

    fn selected_text_range(
        &mut self,
        _: bool,
        _: &mut Window,
        _: &mut Context<Self>,
    ) -> Option<UTF16Selection> {
        Some(UTF16Selection {
            range: self.as_utf16(self.selection()),
            reversed: self.caret < self.anchor,
        })
    }

    fn marked_text_range(&self, _: &mut Window, _: &mut Context<Self>) -> Option<Range<usize>> {
        self.marked.clone().map(|range| self.as_utf16(range))
    }

    fn unmark_text(&mut self, _: &mut Window, cx: &mut Context<Self>) {
        self.marked = None;
        cx.notify();
    }

    fn replace_text_in_range(
        &mut self,
        range: Option<Range<usize>>,
        text: &str,
        _: &mut Window,
        cx: &mut Context<Self>,
    ) {
        self.replace(self.edit_range(range), text, cx);
    }

    fn replace_and_mark_text_in_range(
        &mut self,
        range: Option<Range<usize>>,
        text: &str,
        selection: Option<Range<usize>>,
        _: &mut Window,
        cx: &mut Context<Self>,
    ) {
        let range = self.edit_range(range);
        let start = range.start;
        self.replace(range, text, cx);
        if start != self.caret {
            self.marked = Some(start..self.caret);
        }
        if let Some(selection) = selection {
            let marked = &self.text[start..self.caret];
            self.anchor = start + byte_offset(marked, selection.start);
            self.caret = start + byte_offset(marked, selection.end);
        }
    }

    fn bounds_for_range(
        &mut self,
        range: Range<usize>,
        bounds: Bounds<Pixels>,
        _: &mut Window,
        _: &mut Context<Self>,
    ) -> Option<Bounds<Pixels>> {
        let (_, line, offset) = self.last_line.as_ref()?;
        let range = self.byte_index_from_utf16(range);
        Some(Bounds::from_corners(
            point(
                bounds.left() + line.x_for_index(range.start) - *offset,
                bounds.top(),
            ),
            point(
                bounds.left() + line.x_for_index(range.end) - *offset,
                bounds.bottom(),
            ),
        ))
    }

    fn character_index_for_point(
        &mut self,
        point: Point<Pixels>,
        _: &mut Window,
        _: &mut Context<Self>,
    ) -> Option<usize> {
        Some(self.text[..self.index_at(point)].encode_utf16().count())
    }
}

impl Render for TextField {
    fn render(&mut self, _: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let input = cx.entity();
        let is_palette = self.style == FieldStyle::Palette;
        let is_search = self.style != FieldStyle::Form;
        let font_size = if is_palette { 15. } else { 14. };
        let text = if self.masked {
            "*".repeat(self.text.len())
        } else {
            self.text.clone()
        };
        let selection = self.selection();
        let caret = self.caret;
        let marked = self.marked.clone();
        let focus = self.focus.clone();
        let has_text = !text.is_empty();
        let placeholder = self.placeholder.clone();
        div()
            .id("text-field")
            .on_action(cx.listener(|this, _: &menus::Copy, _, cx| this.copy(false, cx)))
            .on_action(cx.listener(|this, _: &menus::Cut, _, cx| this.copy(true, cx)))
            .on_action(cx.listener(|this, _: &menus::Paste, _, cx| this.paste(cx)))
            .on_action(cx.listener(|this, _: &menus::SelectAll, _, cx| this.select_all(cx)))
            .on_action(cx.listener(|this, _: &menus::Undo, _, cx| this.undo(cx)))
            .on_action(cx.listener(|this, _: &menus::Redo, _, cx| this.redo(cx)))
            .track_focus(&self.focus)
            .tab_index(0)
            .on_key_down(cx.listener(Self::key))
            .on_mouse_down(
                MouseButton::Left,
                cx.listener(|this, event: &gpui::MouseDownEvent, window, cx| {
                    this.focus.focus(window);
                    this.caret = this.index_at(event.position);
                    if !event.modifiers.shift {
                        this.anchor = this.caret;
                    }
                    this.dragging = true;
                    cx.notify();
                }),
            )
            .on_mouse_move(cx.listener(|this, event: &gpui::MouseMoveEvent, _, cx| {
                if this.dragging {
                    this.caret = this.index_at(event.position);
                    cx.notify();
                }
            }))
            .on_mouse_up(
                MouseButton::Left,
                cx.listener(|this, _, _, _| this.dragging = false),
            )
            .on_mouse_up_out(
                MouseButton::Left,
                cx.listener(|this, _, _, _| this.dragging = false),
            )
            .cursor(gpui::CursorStyle::IBeam)
            .w_full()
            .min_w(px(0.))
            .flex_shrink_0()
            .h(px(if is_search { 48. } else { 40. }))
            .px(px(if is_palette { 14. } else { 12. }))
            .gap(px(10.))
            .flex()
            .items_center()
            .when(!is_palette, |v| {
                v.rounded(theme::radius::lg())
                    .border_1()
                    .bg(shell::surface())
                    .border_color(shell::tint(shell::ink(), 0.1))
                    .focus(|s| s.border_color(theme::accent()))
            })
            .when(is_palette, |v| {
                v.border_b_1().border_color(shell::tint(shell::ink(), 0.08))
            })
            .when(is_search, |v| {
                v.child(
                    gpui::svg()
                        .path("search")
                        .size(px(16.))
                        .flex_shrink_0()
                        .text_color(shell::muted()),
                )
            })
            .child(
                div().flex_1().min_w(px(0.)).overflow_hidden().child(
                    canvas(
                        |_, _, _| (),
                        move |bounds, _, window, cx| {
                            let display: SharedString =
                                if has_text { text.into() } else { placeholder };
                            let style = window.text_style();
                            let run = TextRun {
                                len: display.len(),
                                font: style.font(),
                                color: if has_text {
                                    shell::ink()
                                } else {
                                    shell::tint(shell::ink(), 0.38)
                                }
                                .into(),
                                background_color: None,
                                underline: None,
                                strikethrough: None,
                            };
                            let runs = if let Some(marked) = marked {
                                vec![
                                    TextRun {
                                        len: marked.start,
                                        ..run.clone()
                                    },
                                    TextRun {
                                        len: marked.len(),
                                        underline: Some(UnderlineStyle {
                                            color: Some(run.color),
                                            thickness: px(1.),
                                            wavy: false,
                                        }),
                                        ..run.clone()
                                    },
                                    TextRun {
                                        len: run.len - marked.end,
                                        ..run
                                    },
                                ]
                                .into_iter()
                                .filter(|run| run.len > 0)
                                .collect()
                            } else {
                                vec![run]
                            };
                            let line = window.text_system().shape_line(
                                display,
                                px(font_size),
                                &runs,
                                None,
                            );
                            let width = (bounds.size.width - px(2.)).max(px(0.));
                            let offset = (line.x_for_index(caret) - width).max(px(0.));
                            let origin = bounds.origin - point(offset, px(0.));
                            window.handle_input(
                                &focus,
                                ElementInputHandler::new(bounds, input.clone()),
                                cx,
                            );
                            if focus.is_focused(window) && !selection.is_empty() {
                                let first = line.x_for_index(selection.start);
                                let last = line.x_for_index(selection.end);
                                window.paint_quad(fill(
                                    Bounds::new(
                                        origin + point(first.min(last), px(1.)),
                                        size((last - first).abs(), px(18.)),
                                    ),
                                    theme::accent_alpha(0.35),
                                ));
                            }
                            let _ = line.paint(origin, px(20.), window, cx);
                            if focus.is_focused(window) && selection.is_empty() {
                                window.paint_quad(fill(
                                    Bounds::new(
                                        origin + point(line.x_for_index(caret), px(2.)),
                                        size(px(1.), px(16.)),
                                    ),
                                    theme::accent(),
                                ));
                            }
                            input.update(cx, |input, _| {
                                input.last_line = Some((bounds, line, offset))
                            });
                        },
                    )
                    .w_full()
                    .h(px(20.)),
                ),
            )
    }
}

impl Focusable for TextField {
    fn focus_handle(&self, _: &App) -> FocusHandle {
        self.focus.clone()
    }
}
