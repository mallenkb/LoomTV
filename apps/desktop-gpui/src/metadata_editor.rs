use crate::ui::ScrollAxisExt as _;
use crate::posters;
use crate::{library::Library, theme};
use gpui::{
    Context, Div, ElementId, Entity, EventEmitter, FocusHandle, Focusable, FontWeight, IntoElement,
    KeyDownEvent, ObjectFit, Render, RenderImage, SharedString, Stateful, StyledImage, Window, div,
    img, prelude::*, px,
};
use serde::{Deserialize, Serialize};
use std::{cell::Cell, io::Write, process::Stdio, sync::Arc};

use crate::{catalog::Title, text_field::TextField};

#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ProviderMatch {
    imdb_id: String,
    rating: Option<f64>,
}

#[derive(Clone, Serialize, Deserialize)]
pub(crate) struct MetadataFields {
    title: String,
    summary: String,
    year: Option<i32>,
    genres: Vec<String>,
    #[serde(rename = "match", skip_serializing_if = "Option::is_none")]
    matched: Option<ProviderMatch>,
}

#[derive(Deserialize)]
struct ProviderCandidate {
    #[serde(flatten)]
    metadata: MetadataFields,
    poster: Option<String>,
    backdrop: Option<String>,
    #[serde(skip)]
    poster_preview: Option<Arc<RenderImage>>,
    #[serde(skip)]
    backdrop_preview: Option<Arc<RenderImage>>,
}

#[derive(Copy, Clone, PartialEq, Eq)]
enum PickerTab {
    Metadata,
    Description,
    Poster,
    Background,
    Edit,
}

impl PickerTab {
    fn title(self) -> &'static str {
        match self {
            Self::Metadata => "Choose Metadata",
            Self::Description => "Choose Description",
            Self::Poster => "Choose Poster",
            Self::Background => "Choose Background",
            Self::Edit => "Edit metadata",
        }
    }
}

#[derive(Copy, Clone)]
struct Crop {
    zoom: f32,
    horizontal: f32,
    vertical: f32,
}

impl Default for Crop {
    fn default() -> Self {
        Self {
            zoom: 1.,
            horizontal: 0.,
            vertical: 0.,
        }
    }
}

impl Crop {
    fn bounds(self, width: f32, height: f32, aspect: f32) -> (f32, f32, f32, f32) {
        let w = width.min(height * aspect) / self.zoom;
        let h = height.min(width / aspect) / self.zoom;
        (
            (width - w) * (0.5 + self.horizontal / 100.),
            (height - h) * (0.5 + self.vertical / 100.),
            w,
            h,
        )
    }
}

struct CropImage {
    name: String,
    width: u32,
    height: u32,
    image: Arc<image::DynamicImage>,
    preview: Arc<RenderImage>,
}

pub(crate) struct ArtworkPicker {
    library: gpui::WeakEntity<Library>,
    id: String,
    open: bool,
    backdrop: bool,
    busy: bool,
    generation: u64,
    image: Option<CropImage>,
    crop: Crop,
    error: Option<String>,
    focus: FocusHandle,
    previous_focus: Option<FocusHandle>,
    take_focus: bool,
    slider_bounds: [Cell<gpui::Bounds<gpui::Pixels>>; 3],
}

impl ArtworkPicker {
    pub(crate) fn new(
        library: gpui::WeakEntity<Library>,
        id: String,
        cx: &mut Context<Self>,
    ) -> Self {
        cx.on_release(|this, cx| {
            if let Some(image) = this.image.take() {
                cx.drop_image(image.preview, None);
            }
        })
        .detach();
        Self {
            library,
            id,
            open: false,
            backdrop: false,
            busy: false,
            generation: 0,
            image: None,
            crop: Crop::default(),
            error: None,
            focus: cx.focus_handle(),
            previous_focus: None,
            take_focus: false,
            slider_bounds: Default::default(),
        }
    }

    pub(crate) fn choose(&mut self, backdrop: bool, cx: &mut Context<Self>) {
        if self.open
            || !self
                .library
                .upgrade()
                .is_some_and(|lib| lib.read(cx).can_choose_poster(&self.id))
        {
            return;
        }
        self.generation += 1;
        let generation = self.generation;
        self.open = true;
        self.busy = true;
        self.take_focus = true;
        self.backdrop = backdrop;
        self.error = None;
        self.crop = Crop::default();
        let result = cx.prompt_for_paths(gpui::PathPromptOptions {
            files: true,
            directories: false,
            multiple: false,
            prompt: Some(
                if backdrop {
                    "Choose background image"
                } else {
                    "Choose poster image"
                }
                .into(),
            ),
        });
        cx.spawn(async move |this, cx| {
            let decoded = match result.await {
                Ok(Ok(Some(paths))) if !paths.is_empty() => {
                    let path = paths.into_iter().next().unwrap();
                    cx.background_executor()
                        .spawn(async move {
                            let bytes = crate::media_shelf::content::read_image_file(&path)?;
                            let image = crate::media_shelf::content::decode_image(&bytes)?;
                            let (width, height) = (image.width(), image.height());
                            let image = if width > 2560 || height > 2560 {
                                image.thumbnail(2560, 2560)
                            } else {
                                image
                            };
                            let preview = crate::media_shelf::content::render_image(
                                image.thumbnail(1280, 1280),
                                1280,
                                1280,
                            );
                            Ok::<_, anyhow::Error>(Some(CropImage {
                                name: path
                                    .file_name()
                                    .unwrap_or_default()
                                    .to_string_lossy()
                                    .into_owned(),
                                width,
                                height,
                                image: Arc::new(image),
                                preview,
                            }))
                        })
                        .await
                }
                Ok(Ok(_)) => Ok(None),
                _ => Err(anyhow::anyhow!("Could not open the image picker.")),
            };
            let _ = this.update(cx, |this, cx| {
                if this.generation != generation {
                    return;
                }
                this.busy = false;
                match decoded {
                    Ok(Some(image)) => this.image = Some(image),
                    Ok(None) => this.open = false,
                    Err(error) => this.error = Some(error.to_string()),
                }
                cx.notify();
            });
        })
        .detach();
        cx.notify();
    }

    fn close(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        self.generation += 1;
        self.open = false;
        self.busy = false;
        if let Some(image) = self.image.take() {
            cx.drop_image(image.preview, None);
        }
        if let Some(previous) = self.previous_focus.take() {
            previous.focus(window);
        }
        cx.notify();
    }

    fn save(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        if self.busy {
            return;
        }
        let Some(image) = self.image.as_ref().map(|i| i.image.clone()) else {
            return;
        };
        let Some(lib) = self.library.upgrade() else {
            return;
        };
        let crop = self.crop;
        let backdrop = self.backdrop;
        let id = self.id.clone();
        let Some(request) = lib.update(cx, |lib, cx| lib.start_cropped_artwork(&id, backdrop, cx))
        else {
            self.error = Some("Artwork cannot be saved for this title.".into());
            cx.notify();
            return;
        };
        let job = cx.background_executor().spawn(async move {
            let (w, h) = (image.width(), image.height());
            let (x, y, cw, ch) = crop.bounds(
                w as f32,
                h as f32,
                if backdrop { 16. / 9. } else { 2. / 3. },
            );
            let (cw, ch) = (
                (cw.round() as u32).clamp(1, w),
                (ch.round() as u32).clamp(1, h),
            );
            let cropped = image.crop_imm(
                (x.round() as u32).min(w - cw),
                (y.round() as u32).min(h - ch),
                cw,
                ch,
            );
            // Use the existing upload encoder, including its JPEG byte budget.
            let temp = tempfile::NamedTempFile::new()?;
            cropped.write_to(
                &mut std::io::BufWriter::new(temp.as_file()),
                image::ImageFormat::Png,
            )?;
            posters::prepare_upload(temp.path(), backdrop)
        });
        cx.spawn(async move |_, cx| {
            let outcome = job
                .await
                .map_err(|e| format!("Could not prepare the image. {e}"));
            let _ = lib.update(cx, |lib, cx| {
                lib.finish_cropped_artwork(id, request, backdrop, outcome, cx)
            });
        })
        .detach();
        self.close(window, cx);
    }

    fn set_slider(&mut self, index: usize, value: f32, cx: &mut Context<Self>) {
        match index {
            0 => self.crop.zoom = (value.clamp(1., 3.) * 100.).round() / 100.,
            1 => self.crop.horizontal = value.round().clamp(-50., 50.),
            _ => self.crop.vertical = value.round().clamp(-50., 50.),
        }
        cx.notify();
    }

    fn slider(&self, index: usize, label: &'static str, cx: &mut Context<Self>) -> Div {
        let (lo, hi, val) = match index {
            0 => (1., 3., self.crop.zoom),
            1 => (-50., 50., self.crop.horizontal),
            _ => (-50., 50., self.crop.vertical),
        };
        let view = cx.weak_entity();
        let set = move |this: &mut Self, x: gpui::Pixels, cx: &mut Context<Self>| {
            let bounds = this.slider_bounds[index].get();
            if bounds.size.width > px(0.) {
                this.set_slider(
                    index,
                    lo + (hi - lo) * ((x - bounds.left()) / bounds.size.width).clamp(0., 1.),
                    cx,
                );
            }
        };
        div()
            .flex_1()
            .min_w_0()
            .child(div().text_xs().child(format!(
                "{label}  {}",
                if index == 0 {
                    format!("{:.0}%", val * 100.)
                } else {
                    format!("{val:+.0}")
                }
            )))
            .child(
                div()
                    .id(("crop-slider", index))
                    .focusable()
                    .tab_stop(true)
                    .cursor_pointer()
                    .h(px(30.))
                    .relative()
                    .mt_1()
                    .rounded_md()
                    .bg(theme::surface_2())
                    .focus(|s| s.border_1().border_color(theme::accent()))
                    .child(
                        gpui::canvas(
                            move |bounds, _, cx| {
                                if let Some(view) = view.upgrade() {
                                    view.read(cx).slider_bounds[index].set(bounds);
                                }
                            },
                            move |bounds, _, window, _| {
                                let mid = bounds.center().y;
                                for i in 0..=40 {
                                    let x = bounds.left() + bounds.size.width * (i as f32 / 40.);
                                    let h = if i % 5 == 0 { px(12.) } else { px(6.) };
                                    window.paint_quad(gpui::fill(
                                        gpui::Bounds::new(
                                            gpui::point(x, mid - h * 0.5),
                                            gpui::size(px(1.), h),
                                        ),
                                        theme::muted(),
                                    ));
                                }
                                let x =
                                    bounds.left() + bounds.size.width * ((val - lo) / (hi - lo));
                                window.paint_quad(gpui::fill(
                                    gpui::Bounds::new(
                                        gpui::point(x - px(1.), mid - px(10.)),
                                        gpui::size(px(2.), px(20.)),
                                    ),
                                    theme::accent(),
                                ));
                            },
                        )
                        .size_full(),
                    )
                    .on_mouse_down(
                        gpui::MouseButton::Left,
                        cx.listener(move |this, e: &gpui::MouseDownEvent, _, cx| {
                            set(this, e.position.x, cx)
                        }),
                    )
                    .on_mouse_move(cx.listener(move |this, e: &gpui::MouseMoveEvent, _, cx| {
                        if e.pressed_button == Some(gpui::MouseButton::Left) {
                            set(this, e.position.x, cx);
                        }
                    }))
                    .on_key_down(cx.listener(move |this, e: &KeyDownEvent, _, cx| {
                        let step = if index == 0 { 0.01 } else { 1. };
                        let value = match e.keystroke.key.as_str() {
                            "left" | "down" => val - step,
                            "right" | "up" => val + step,
                            "home" => lo,
                            "end" => hi,
                            _ => return,
                        };
                        this.set_slider(index, value, cx);
                        cx.stop_propagation();
                    })),
            )
    }
}

impl Render for ArtworkPicker {
    fn render(&mut self, window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        if !self.open {
            if let Some(previous) = self.previous_focus.take() {
                previous.focus(window);
            }
            return div();
        }
        if self.take_focus {
            self.previous_focus = window.focused(cx);
            self.focus.focus(window);
            self.take_focus = false;
        }
        let aspect = if self.backdrop { 16. / 9. } else { 2. / 3. };
        let vh = f32::from(window.viewport_size().height);
        let vw = f32::from(window.viewport_size().width);
        let h = (vh * 0.42).min((vw - 150.).max(120.) / aspect);
        let mut panel = div()
            .w_full()
            .max_w(px(if self.backdrop { 944. } else { 768. }))
            .max_h(px(vh - 32.))
            .id("crop-panel")
            .overflow_y_scroll().restrict_scroll_axis()
            .p_5()
            .rounded(px(20.))
            .bg(theme::surface())
            .border_1()
            .border_color(theme::panel_border())
            .child(
                div()
                    .text_lg()
                    .font_weight(FontWeight::SEMIBOLD)
                    .child(if self.backdrop {
                        "Background image"
                    } else {
                        "Poster image"
                    }),
            );
        if let Some(image) = &self.image {
            let (x, y, cw, _) = self
                .crop
                .bounds(image.width as f32, image.height as f32, aspect);
            let factor = h * aspect / cw;
            panel = panel
                .child(
                    div()
                        .mx_auto()
                        .mt_4()
                        .relative()
                        .overflow_hidden()
                        .w(px(h * aspect))
                        .h(px(h))
                        .rounded_lg()
                        .bg(theme::bg())
                        .child(
                            img(image.preview.clone())
                                .absolute()
                                .left(px(-x * factor))
                                .top(px(-y * factor))
                                .w(px(image.width as f32 * factor))
                                .h(px(image.height as f32 * factor))
                                .object_fit(ObjectFit::Fill),
                        ),
                )
                .child(
                    div()
                        .mt_3()
                        .flex()
                        .justify_between()
                        .text_sm()
                        .text_color(theme::muted())
                        .child(image.name.clone())
                        .child(format!("{} x {}", image.width, image.height)),
                )
                .child(
                    div()
                        .mt_4()
                        .rounded_lg()
                        .bg(theme::surface_3())
                        .p_4()
                        .child(self.slider(0, "Zoom", cx))
                        .child(
                            div()
                                .mt_3()
                                .flex()
                                .gap_4()
                                .child(self.slider(1, "Horizontal", cx))
                                .child(self.slider(2, "Vertical", cx)),
                        ),
                );
        }
        let button = |id, label, primary| {
            div()
                .id(id)
                .focusable()
                .tab_stop(true)
                .cursor_pointer()
                .rounded_lg()
                .px_3()
                .py_2()
                .text_sm()
                .bg(if primary {
                    theme::accent()
                } else {
                    theme::surface_3()
                })
                .text_color(if primary {
                    theme::accent_foreground()
                } else {
                    theme::text()
                })
                .focus(|s| s.border_1().border_color(theme::accent()))
                .child(label)
        };
        let control =
            |id: &'static str,
             label: &'static str,
             primary: bool,
             action: fn(&mut Self, &mut Window, &mut Context<Self>)| {
                button(id, label, primary)
                    .on_click(cx.listener(move |this, _, w, cx| action(this, w, cx)))
                    .on_key_down(cx.listener(move |this, e: &KeyDownEvent, w, cx| {
                        if matches!(e.keystroke.key.as_str(), "space" | "enter") {
                            action(this, w, cx);
                            cx.stop_propagation();
                        }
                    }))
            };
        div()
            .absolute()
            .inset_0()
            .occlude()
            .flex()
            .items_center()
            .justify_center()
            .p_4()
            .bg(gpui::black().opacity(0.8))
            .text_color(theme::text())
            .track_focus(&self.focus)
            .tab_group()
            .on_key_down(cx.listener(|this, e: &KeyDownEvent, w, cx| {
                match e.keystroke.key.as_str() {
                    "escape" => this.close(w, cx),
                    "tab" => {
                        if e.keystroke.modifiers.shift {
                            w.focus_prev()
                        } else {
                            w.focus_next()
                        };
                    }
                    _ => return,
                };
                cx.stop_propagation();
            }))
            .child(
                panel
                    .when(self.busy, |el| {
                        el.child(div().p_4().child("Preparing crop preview…"))
                    })
                    .when_some(self.error.clone(), |el, e| {
                        el.child(div().p_3().text_color(theme::error()).child(e))
                    })
                    .child(
                        div()
                            .mt_4()
                            .flex()
                            .justify_end()
                            .gap_3()
                            .when(self.image.is_some(), |el| {
                                el.child(control(
                                    "crop-reset",
                                    "Reset crop",
                                    false,
                                    |this, _, cx| {
                                        this.crop = Crop::default();
                                        cx.notify();
                                    },
                                ))
                            })
                            .child(control("crop-cancel", "Cancel", false, Self::close))
                            .when(self.image.is_some(), |el| {
                                el.child(control("crop-save", "Save artwork", true, Self::save))
                            }),
                    ),
            )
    }
}

pub(crate) enum MetadataAction {
    Save {
        media_id: String,
        metadata: MetadataFields,
    },
    ChooseArtwork {
        id: String,
        backdrop: bool,
        source: Option<String>,
    },
    Cancel,
}

pub(crate) struct MetadataEditor {
    media_id: String,
    picker_tab: PickerTab,
    kind: String,
    candidates: Vec<ProviderCandidate>,
    matched: Option<ProviderMatch>,
    searching: bool,
    title: Entity<TextField>,
    summary: Entity<TextField>,
    year: Entity<TextField>,
    genres: Entity<TextField>,
    original_summary: String,
    original_genres: Vec<String>,
    focus: FocusHandle,
    notice: Option<String>,
    saving: bool,
    poster_available: bool,
    poster_pending: bool,
    poster_notice: Option<String>,
}

impl EventEmitter<MetadataAction> for MetadataEditor {}

impl MetadataEditor {
    pub(crate) fn new(
        item: &Title,
        poster_available: bool,
        poster_pending: bool,
        cx: &mut Context<Self>,
    ) -> Self {
        cx.on_release(|this, cx| {
            for c in &mut this.candidates {
                for image in [c.poster_preview.take(), c.backdrop_preview.take()]
                    .into_iter()
                    .flatten()
                {
                    cx.drop_image(image, None);
                }
            }
        })
        .detach();
        let original_summary = item.summary.clone().unwrap_or_default();
        let original_genres = item.genres.clone();
        let title = cx.new(|cx| TextField::new(item.title.clone(), "Title", cx));
        let focus = title.read(cx).focus_handle(cx);
        Self {
            media_id: item.id.clone(),
            picker_tab: if matches!(item.kind.as_str(), "movie" | "series") {
                PickerTab::Metadata
            } else {
                PickerTab::Edit
            },
            kind: item.kind.clone(),
            candidates: Vec::new(),
            matched: None,
            searching: false,
            title,
            summary: cx.new(|cx| TextField::new(original_summary.clone(), "Optional", cx)),
            year: cx.new(|cx| {
                TextField::new(
                    item.year.map(|year| year.to_string()).unwrap_or_default(),
                    "Optional",
                    cx,
                )
            }),
            genres: cx
                .new(|cx| TextField::new(original_genres.join(", "), "Separate with commas", cx)),
            original_summary,
            original_genres,
            focus,
            notice: None,
            saving: false,
            poster_available,
            poster_pending,
            poster_notice: None,
        }
    }

    pub(crate) fn media_id(&self) -> &str {
        &self.media_id
    }

    pub(crate) fn set_poster_available(&mut self, available: bool, cx: &mut Context<Self>) {
        self.poster_available = available;
        cx.notify();
    }

    pub(crate) fn poster_status(
        &mut self,
        pending: bool,
        message: Option<String>,
        cx: &mut Context<Self>,
    ) {
        self.poster_pending = pending;
        self.poster_notice = message;
        cx.notify();
    }

    fn choose_artwork(&mut self, backdrop: bool, source: Option<String>, cx: &mut Context<Self>) {
        if self.poster_available && !self.poster_pending && !self.saving {
            cx.emit(MetadataAction::ChooseArtwork {
                id: self.media_id.clone(),
                backdrop,
                source,
            });
        }
    }

    fn choose_candidate_artwork(&mut self, index: usize, backdrop: bool, cx: &mut Context<Self>) {
        if let Some(candidate) = self.candidates.get(index) {
            let source = if backdrop {
                &candidate.backdrop
            } else {
                &candidate.poster
            };
            if let Some(source) = source.clone() {
                self.choose_artwork(backdrop, Some(source), cx);
            }
        }
    }

    pub(crate) fn focus(&self, window: &mut Window) {
        self.focus.focus(window);
    }

    pub(crate) fn save_failed(&mut self, message: String, cx: &mut Context<Self>) {
        self.saving = false;
        self.notice = Some(message);
        cx.notify();
    }

    fn fields(&self, cx: &Context<Self>) -> Result<MetadataFields, String> {
        let title = self.title.read(cx).value().trim();
        if title.is_empty() || title.encode_utf16().count() > 500 || title.contains('\0') {
            return Err("Enter a title of up to 500 characters.".into());
        }

        let summary = self.summary.read(cx).value();
        let summary = if summary == self.original_summary.replace(['\n', '\r'], " ") {
            self.original_summary.as_str()
        } else {
            summary
        };
        if summary.encode_utf16().count() > 20_000 || summary.contains('\0') {
            return Err("Enter a summary of up to 20,000 characters.".into());
        }

        let year = self.year.read(cx).value().trim();
        let year = if year.is_empty() {
            None
        } else {
            Some(
                year.parse::<i32>()
                    .ok()
                    .filter(|year| (1000..=9999).contains(year))
                    .ok_or_else(|| "Enter a four-digit year or leave it blank.".to_string())?,
            )
        };

        let genres = self.genres.read(cx).value();
        let genres = if genres == self.original_genres.join(", ") {
            self.original_genres.clone()
        } else {
            genres
                .split(',')
                .map(str::trim)
                .filter(|genre| !genre.is_empty())
                .map(str::to_owned)
                .collect()
        };
        if genres.len() > 128
            || genres
                .iter()
                .any(|genre| genre.encode_utf16().count() > 128 || genre.contains('\0'))
        {
            return Err("Enter up to 128 genres with up to 128 characters each.".into());
        }

        Ok(MetadataFields {
            title: title.into(),
            summary: summary.into(),
            year,
            genres,
            matched: self.matched.clone(),
        })
    }

    pub(crate) fn find_match(&mut self, cx: &mut Context<Self>) {
        if self.saving || self.searching {
            return;
        }
        let title = self.title.read(cx).value().trim();
        if title.is_empty() || title.encode_utf16().count() > 500 {
            self.save_failed(
                "Enter a title of up to 500 characters to search.".into(),
                cx,
            );
            return;
        }
        let query = serde_json::json!({"title":title,"kind":self.kind,"year":self.year.read(cx).value().parse::<i32>().ok()});
        self.searching = true;
        for candidate in self.candidates.drain(..) {
            for preview in [candidate.poster_preview, candidate.backdrop_preview]
                .into_iter()
                .flatten()
            {
                cx.drop_image(preview, None);
            }
        }
        self.notice = None;
        cx.notify();
        let lookup = cx.background_executor().spawn(async move {
            let mut command = crate::sidecar::command("metadata.mjs")?;
            let mut child = command
                .stdin(Stdio::piped())
                .stdout(Stdio::piped())
                .stderr(Stdio::null())
                .spawn()?;
            if let Some(mut stdin) = child.stdin.take() {
                stdin.write_all(query.to_string().as_bytes())?;
            }
            let output = child.wait_with_output()?;
            anyhow::ensure!(
                output.status.success() && output.stdout.len() <= 1024 * 1024,
                "The metadata provider is unavailable."
            );
            Ok::<Vec<ProviderCandidate>, anyhow::Error>(serde_json::from_slice(&output.stdout)?)
        });
        cx.spawn(async move |this,cx|{
            let result=lookup.await;
            let _=this.update(cx,|this,cx|{
                this.searching=false;
                match result {
                    Ok(candidates) if candidates.is_empty()=>this.notice=Some("No matching titles returned. Try another title or enter the details below.".into()),
                    Ok(candidates)=>{
                        this.candidates=candidates;
                        this.load_previews(cx);
                    },
                    Err(_)=>this.notice=Some("Could not look up metadata. You can still edit the fields below.".into()),
                }
                cx.notify();
            });
        }).detach();
    }

    fn load_previews(&self, cx: &mut Context<Self>) {
        for (index, candidate) in self.candidates.iter().enumerate() {
            for (backdrop, source) in [(false, &candidate.poster), (true, &candidate.backdrop)] {
                let Some(source) = source.clone() else {
                    continue;
                };
                let request = source.clone();
                let load = cx.background_executor().spawn(async move {
                    let _download = posters::provider_download().await;
                    posters::provider_preview(request, backdrop).ok()
                });
                cx.spawn(async move |this, cx| {
                    let Some(image) = load.await else { return };
                    let _ = this.update(cx, |this, cx| {
                        let Some(candidate) = this.candidates.get_mut(index) else {
                            return;
                        };
                        let (url, preview) = if backdrop {
                            (&candidate.backdrop, &mut candidate.backdrop_preview)
                        } else {
                            (&candidate.poster, &mut candidate.poster_preview)
                        };
                        if url.as_ref() == Some(&source) {
                            *preview = Some(image);
                            cx.notify();
                        }
                    });
                })
                .detach();
            }
        }
    }

    fn choose_match(&mut self, index: usize, cx: &mut Context<Self>) {
        if self.saving {
            return;
        }
        if let Some(candidate) = self
            .candidates
            .get(index)
            .map(|candidate| &candidate.metadata)
        {
            self.title
                .update(cx, |field, cx| field.set_value(&candidate.title, cx));
            self.summary
                .update(cx, |field, cx| field.set_value(&candidate.summary, cx));
            self.year.update(cx, |field, cx| {
                field.set_value(
                    candidate.year.map(|y| y.to_string()).unwrap_or_default(),
                    cx,
                )
            });
            self.genres.update(cx, |field, cx| {
                field.set_value(candidate.genres.join(", "), cx)
            });
            self.matched = candidate.matched.clone();
            self.picker_tab = PickerTab::Edit;
            self.notice = Some("Review the matched details, then save.".into());
        }
        cx.notify();
    }

    fn matches_panel(
        &self,
        width: gpui::Pixels,
        picker: Option<&Entity<ArtworkPicker>>,
        cx: &mut Context<Self>,
    ) -> Div {
        let tab = self.picker_tab;
        let artwork = matches!(tab, PickerTab::Poster | PickerTab::Background);
        let background = tab == PickerTab::Background;
        let mut panel = div().flex().flex_col().gap_3();
        if artwork && self.poster_available {
            let picker = picker.cloned();
            panel = panel.child(div().flex().justify_end().child(Self::button(
                "local-artwork",
                "Choose image file…",
                !self.saving && !self.poster_pending,
                false,
                cx,
                move |this, cx| {
                    if let Some(picker) = &picker {
                        picker.update(cx, |p, cx| p.choose(background, cx));
                    } else {
                        this.choose_artwork(background, None, cx);
                    }
                },
            )));
        }
        if self.candidates.is_empty() {
            return panel
                .child(
                    div()
                        .rounded_lg()
                        .bg(theme::surface_2())
                        .p_6()
                        .text_sm()
                        .text_color(theme::muted())
                        .child(if self.searching {
                            "Searching Cinemeta…"
                        } else {
                            "No matching metadata was found."
                        }),
                )
                .when(!self.searching, |el| {
                    el.child(Self::button(
                        "metadata-retry",
                        "Search again",
                        !self.saving,
                        false,
                        cx,
                        Self::find_match,
                    ))
                });
        }
        let mut gallery = div().flex().flex_wrap().gap_3();
        let columns = if width >= px(960.) {
            4.
        } else if width >= px(700.) {
            3.
        } else {
            2.
        };
        let card_width = (width - px(40. + 12. * (columns - 1.))) / columns;
        let mut seen = std::collections::HashSet::new();
        for (index, candidate) in self.candidates.iter().enumerate() {
            let m = &candidate.metadata;
            if artwork {
                let (url, preview) = if background {
                    (&candidate.backdrop, &candidate.backdrop_preview)
                } else {
                    (&candidate.poster, &candidate.poster_preview)
                };
                let Some(url) = url.as_deref().filter(|u| seen.insert(*u)) else {
                    continue;
                };
                let _ = url;
                gallery = gallery.child(
                    div()
                        .relative()
                        .w(card_width)
                        .h(card_width * if background { 0.625 } else { 1.5 })
                        .rounded_xl()
                        .bg(theme::surface_2())
                        .border_1()
                        .border_color(theme::panel_border())
                        .when_some(preview.as_ref(), |el, img_ref| {
                            el.child(
                                img(img_ref.clone())
                                    .absolute()
                                    .inset_0()
                                    .size_full()
                                    .rounded_xl()
                                    .object_fit(ObjectFit::Cover),
                            )
                        })
                        .child(
                            div()
                                .absolute()
                                .top_2()
                                .left_2()
                                .px_2()
                                .py_1()
                                .rounded_full()
                                .bg(gpui::black().opacity(0.75))
                                .text_xs()
                                .child("Cinemeta"),
                        )
                        .child(div().absolute().bottom_2().right_2().child(Self::button(
                            ("apply-art", index),
                            if background {
                                "Use background"
                            } else {
                                "Use poster"
                            },
                            !self.saving && !self.poster_pending,
                            true,
                            cx,
                            move |this, cx| this.choose_candidate_artwork(index, background, cx),
                        ))),
                );
                continue;
            }
            if tab == PickerTab::Description && m.summary.trim().is_empty() {
                continue;
            }
            let summary = if m.summary.is_empty() {
                "No summary provided."
            } else {
                &m.summary
            };
            let mut card = div()
                .rounded_xl()
                .border_1()
                .border_color(theme::panel_border())
                .bg(theme::surface_2())
                .p_4()
                .flex()
                .flex_col()
                .gap_3();
            if tab == PickerTab::Metadata {
                card = card.child(
                    div()
                        .flex()
                        .items_center()
                        .gap_2()
                        .child(
                            div()
                                .flex_1()
                                .text_lg()
                                .font_weight(FontWeight::SEMIBOLD)
                                .child(m.title.clone()),
                        )
                        .when_some(m.year, |el, y| {
                            el.child(
                                div()
                                    .text_xs()
                                    .text_color(theme::muted())
                                    .child(y.to_string()),
                            )
                        })
                        .child(
                            div()
                                .rounded_full()
                                .border_1()
                                .border_color(theme::panel_border())
                                .px_2()
                                .text_xs()
                                .child("Cinemeta"),
                        )
                        .when_some(m.matched.as_ref().and_then(|p| p.rating), |el, r| {
                            el.child(div().text_xs().child(format!("★ {r:.1}")))
                        }),
                );
            }
            card = card.child(
                div()
                    .text_sm()
                    .text_color(theme::muted())
                    .when(tab == PickerTab::Metadata, |el| el.truncate())
                    .child(summary.to_owned()),
            );
            if tab == PickerTab::Metadata {
                card = card.child(
                    div()
                        .flex()
                        .gap_4()
                        .child(
                            div()
                                .w(px(169.))
                                .h(px(254.))
                                .rounded_lg()
                                .bg(theme::surface())
                                .when_some(candidate.poster_preview.as_ref(), |el, image| {
                                    el.child(
                                        img(image.clone())
                                            .size_full()
                                            .rounded_lg()
                                            .object_fit(ObjectFit::Cover),
                                    )
                                }),
                        )
                        .child(
                            div()
                                .flex_1()
                                .min_w_0()
                                .h(px(254.))
                                .rounded_lg()
                                .bg(theme::bg())
                                .flex()
                                .items_center()
                                .justify_center()
                                .when_some(candidate.backdrop_preview.as_ref(), |el, image| {
                                    el.child(
                                        img(image.clone())
                                            .size_full()
                                            .rounded_lg()
                                            .object_fit(ObjectFit::Cover),
                                    )
                                })
                                .when(candidate.backdrop_preview.is_none(), |el| {
                                    el.child(
                                        div()
                                            .text_xs()
                                            .text_color(theme::faint())
                                            .child("No background"),
                                    )
                                }),
                        ),
                );
            }
            panel = panel.child(
                card.child(
                    div()
                        .flex()
                        .items_center()
                        .justify_between()
                        .gap_2()
                        .child(
                            div().flex_1().text_xs().text_color(theme::faint()).child(
                                m.genres
                                    .iter()
                                    .take(3)
                                    .cloned()
                                    .collect::<Vec<_>>()
                                    .join(" • "),
                            ),
                        )
                        .child(Self::button(
                            ("provider-match", index),
                            if tab == PickerTab::Description {
                                "Use description"
                            } else {
                                "Use metadata"
                            },
                            !self.saving,
                            true,
                            cx,
                            move |this, cx| {
                                if tab == PickerTab::Description {
                                    if let Some(c) = this.candidates.get(index) {
                                        this.summary.update(cx, |field, cx| {
                                            field.set_value(&c.metadata.summary, cx)
                                        });
                                        this.picker_tab = PickerTab::Edit;
                                        cx.notify();
                                    }
                                } else {
                                    this.choose_match(index, cx);
                                }
                            },
                        )),
                ),
            );
        }
        if artwork && seen.is_empty() {
            panel = panel.child(
                div()
                    .rounded_lg()
                    .bg(theme::surface_2())
                    .p_6()
                    .text_sm()
                    .text_color(theme::muted())
                    .child(if background {
                        "None of the matching results provide a background image."
                    } else {
                        "None of the matching results provide a poster image."
                    }),
            );
        }
        panel.child(gallery)
    }

    fn save(&mut self, cx: &mut Context<Self>) {
        if self.saving {
            return;
        }
        match self.fields(cx) {
            Ok(metadata) => {
                self.saving = true;
                self.notice = None;
                cx.emit(MetadataAction::Save {
                    media_id: self.media_id.clone(),
                    metadata,
                });
                cx.notify();
            }
            Err(message) => self.save_failed(message, cx),
        }
    }

    fn cancel(&mut self, cx: &mut Context<Self>) {
        if !self.saving {
            cx.emit(MetadataAction::Cancel);
        }
    }

    fn field(label: &'static str, value: &Entity<TextField>) -> Div {
        div()
            .w_full()
            .flex()
            .flex_col()
            .gap_1()
            .child(
                div()
                    .text_size(px(14.))
                    .font_weight(FontWeight::SEMIBOLD)
                    .child(label),
            )
            .child(value.clone())
    }

    fn button(
        id: impl Into<ElementId>,
        label: impl Into<SharedString>,
        enabled: bool,
        primary: bool,
        cx: &mut Context<Self>,
        action: impl Fn(&mut Self, &mut Context<Self>) + Clone + 'static,
    ) -> Stateful<Div> {
        let key = action.clone();
        div()
            .id(id)
            .rounded_lg()
            .px_3()
            .py_2()
            .text_sm()
            .font_weight(FontWeight::MEDIUM)
            .border_1()
            .border_color(theme::panel_border())
            .bg(if primary {
                theme::text()
            } else {
                theme::surface_2()
            })
            .text_color(if primary {
                theme::accent_foreground()
            } else {
                theme::text()
            })
            .opacity(if enabled { 1. } else { 0.5 })
            .child(label.into())
            .when(enabled, |b| {
                b.focusable()
                    .tab_stop(true)
                    .cursor_pointer()
                    .hover(|s| {
                        s.bg(if primary {
                            theme::hsla(theme::text()).opacity(0.9)
                        } else {
                            theme::hsla(theme::surface_3())
                        })
                    })
                    .active(|s| s.opacity(0.8))
                    .focus(|s| s.border_color(theme::accent()))
                    .on_click(cx.listener(move |this, _, _, cx| action(this, cx)))
                    .on_key_down(cx.listener(move |this, e: &KeyDownEvent, _, cx| {
                        if matches!(e.keystroke.key.as_str(), "enter" | "space") {
                            key(this, cx);
                            cx.stop_propagation();
                        }
                    }))
            })
    }
}

impl Render for MetadataEditor {
    fn render(&mut self, window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let library = window
            .root::<crate::Desktop>()
            .flatten()
            .map(|root| root.read(cx).library.clone());
        let width = (window.viewport_size().width
            - px(if crate::appearance::classic() {
                224.
            } else {
                112.
            }))
        .min(px(944.))
        .max(px(160.));
        let height = (window.viewport_size().height - px(128.)).max(px(200.));
        let picker = library.as_ref().map(|lib| {
            window.use_keyed_state("metadata-crop", cx, |_, cx| {
                ArtworkPicker::new(lib.downgrade(), self.media_id.clone(), cx)
            })
        });
        let provider = matches!(self.kind.as_str(), "series" | "movie");
        let tab = self.picker_tab;
        let mut body = div()
            .id("metadata-panel-scroll")
            .min_h_0()
            .overflow_y_scroll().restrict_scroll_axis()
            .p_5()
            .flex()
            .flex_col()
            .gap_4();
        if provider || self.poster_available {
            body = body.child(
                div().flex().flex_wrap().gap_2().children(
                    [
                        (PickerTab::Metadata, "Metadata"),
                        (PickerTab::Description, "Description"),
                        (PickerTab::Poster, "Posters"),
                        (PickerTab::Background, "Backgrounds"),
                        (PickerTab::Edit, "Edit details"),
                    ]
                    .into_iter()
                    .filter(|(t, _)| match t {
                        PickerTab::Poster | PickerTab::Background => self.poster_available,
                        PickerTab::Edit => true,
                        _ => provider,
                    })
                    .map(|(t, label)| {
                        Self::button(label, label, !self.saving, t == tab, cx, move |this, cx| {
                            this.picker_tab = t;
                            cx.notify();
                        })
                    }),
                ),
            );
        }
        body = if tab == PickerTab::Edit {
            body.child(Self::field("Title", &self.title))
                .child(Self::field("Summary", &self.summary))
                .child(Self::field("Year", &self.year))
                .child(Self::field("Genres", &self.genres))
                .child(
                    div()
                        .flex()
                        .justify_end()
                        .gap_2()
                        .when(provider, |el| {
                            el.child(Self::button(
                                "metadata-search",
                                "Find match on Cinemeta",
                                !self.searching && !self.saving,
                                false,
                                cx,
                                |this, cx| {
                                    this.picker_tab = PickerTab::Metadata;
                                    this.find_match(cx);
                                },
                            ))
                        })
                        .child(Self::button(
                            "save-metadata",
                            if self.saving {
                                "Saving…"
                            } else {
                                "Save metadata"
                            },
                            !self.saving,
                            true,
                            cx,
                            Self::save,
                        )),
                )
        } else {
            body.child(self.matches_panel(width, picker.as_ref(), cx))
        };
        let dialog = div()
            .id("metadata-editor")
            .tab_group()
            .w(width)
            .max_h(height)
            .rounded(px(20.))
            .bg(theme::surface())
            .border_1()
            .border_color(theme::panel_border())
            .flex()
            .flex_col()
            .overflow_hidden()
            .on_key_down(cx.listener(
                |this, e: &KeyDownEvent, w, cx| match e.keystroke.key.as_str() {
                    "escape" => {
                        this.cancel(cx);
                        cx.stop_propagation();
                    }
                    "tab" => {
                        if e.keystroke.modifiers.shift {
                            w.focus_prev()
                        } else {
                            w.focus_next()
                        };
                        cx.stop_propagation();
                    }
                    _ => (),
                },
            ))
            .child(
                div()
                    .flex()
                    .items_center()
                    .justify_between()
                    .px_5()
                    .py_4()
                    .border_b_1()
                    .border_color(theme::panel_border())
                    .child(
                        div()
                            .text_base()
                            .font_weight(FontWeight::SEMIBOLD)
                            .child(tab.title()),
                    )
                    .child(
                        Self::button("close-metadata", "×", !self.saving, false, cx, Self::cancel)
                            .size(px(36.))
                            .p_0()
                            .flex()
                            .items_center()
                            .justify_center()
                            .tooltip(crate::shell::hint("Close metadata picker")),
                    ),
            )
            .child(
                body.when_some(self.notice.clone(), |el, msg| {
                    el.child(
                        div()
                            .rounded_lg()
                            .bg(theme::surface_2())
                            .p_3()
                            .text_sm()
                            .child(msg),
                    )
                })
                .when(self.poster_pending, |el| el.child("Saving artwork…"))
                .when_some(self.poster_notice.clone(), |el, msg| {
                    el.child(div().text_sm().text_color(theme::muted()).child(msg))
                }),
            );
        div()
            .relative()
            .size_full()
            .min_h_0()
            .text_color(theme::text())
            .children(library)
            .child(
                div()
                    .absolute()
                    .inset_0()
                    .occlude()
                    .bg(gpui::black().opacity(0.80))
                    .flex()
                    .items_center()
                    .justify_center()
                    .child(dialog),
            )
            .children(picker)
    }
}
