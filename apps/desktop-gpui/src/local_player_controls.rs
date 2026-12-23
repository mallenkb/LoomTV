use crate::ui::ScrollAxisExt as _;
use super::{Control, LocalPlayer, Phase, timestamp};
use crate::{shell::hint, theme};
use gpui::{
    Animation, AnimationExt, Bounds, Context, Div, ElementId, FontWeight, KeyDownEvent,
    MouseButton, Pixels, Point, RenderImage, SharedString, Stateful, Task, Window,
    canvas, div, fill, img, linear_color_stop, linear_gradient, point, prelude::*, px, relative,
    size,
};
use std::{
    cell::Cell,
    collections::VecDeque,
    path::{Path, PathBuf},
    rc::Rc,
    sync::{
        Arc, OnceLock,
        atomic::{AtomicBool, Ordering},
    },
    time::{Duration, Instant},
};

const HIDE_DELAY: Duration = Duration::from_secs(3);
const TOP_FADE: f32 = 0.2;
const BAR_FADE: f32 = 0.3;
const PANEL_WIDTH: f32 = 360.;
const SPEEDS: [f32; 6] = [0.5, 0.75, 1., 1.25, 1.5, 2.];
fn black(alpha: f32) -> gpui::Hsla {
    gpui::black().opacity(alpha)
}
fn white(alpha: f32) -> gpui::Hsla {
    gpui::white().opacity(alpha)
}

#[derive(Clone, Copy, PartialEq)]
pub(super) enum Panel {
    Subtitles,
    Audio,
    Video,
    Episodes,
}

#[derive(Clone, Copy, PartialEq, Eq, Hash)]
enum Icon {
    Close,
    Next,
    Play,
    Pause,
    Skip(bool),
    Volume(bool),
    Episode(bool),
    Episodes,
    Subtitles,
    Settings,
    Fullscreen(bool),
}

/* Lucide icon geometry.
ISC License

Copyright (c) 2026 Lucide Icons and Contributors

Permission to use, copy, modify, and/or distribute this software for any
purpose with or without fee is hereby granted, provided that the above
copyright notice and this permission notice appear in all copies.

THE SOFTWARE IS PROVIDED "AS IS" AND THE AUTHOR DISCLAIMS ALL WARRANTIES
WITH REGARD TO THIS SOFTWARE INCLUDING ALL IMPLIED WARRANTIES OF
MERCHANTABILITY AND FITNESS. IN NO EVENT SHALL THE AUTHOR BE LIABLE FOR
ANY SPECIAL, DIRECT, INDIRECT, OR CONSEQUENTIAL DAMAGES OR ANY DAMAGES
WHATSOEVER RESULTING FROM LOSS OF USE, DATA OR PROFITS, WHETHER IN AN
ACTION OF CONTRACT, NEGLIGENCE OR OTHER TORTIOUS ACTION, ARISING OUT OF
OR IN CONNECTION WITH THE USE OR PERFORMANCE OF THIS SOFTWARE.

The MIT License (MIT) (for the icons listed above)

Copyright (c) 2013-present Cole Bemis

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.

*/
type IconCache = std::collections::HashMap<(Icon,u32),Arc<RenderImage>>;
static ICONS: OnceLock<IconCache> = OnceLock::new();
impl Icon {
    fn geometry(self) -> &'static str { match self {
            Self::Close => r#"<path d="M18 6 6 18"/><path d="m6 6 12 12"/>"#,
            Self::Next => r#"<path d="M21 4v16"/><path d="M6.029 4.285A2 2 0 0 0 3 6v12a2 2 0 0 0 3.029 1.715l9.997-5.998a2 2 0 0 0 .003-3.432z"/>"#,
            Self::Play => r#"<path d="M5 5a2 2 0 0 1 3.008-1.728l11.997 6.998a2 2 0 0 1 .003 3.458l-12 7A2 2 0 0 1 5 19z"/>"#,
            Self::Pause => r#"<rect x="14" y="3" width="5" height="18" rx="1"/><rect x="5" y="3" width="5" height="18" rx="1"/>"#,
            Self::Skip(false) => r#"<path d="M3 12a9 9 0 1 0 9-9 9.75 9.75 0 0 0-6.74 2.74L3 8"/><path d="M3 3v5h5"/>"#,
            Self::Skip(true) => r#"<path d="M21 12a9 9 0 1 1-9-9c2.52 0 4.93 1 6.74 2.74L21 8"/><path d="M21 3v5h-5"/>"#,
            Self::Volume(false) => r#"<path d="M11 4.702a.705.705 0 0 0-1.203-.498L6.413 7.587A1.4 1.4 0 0 1 5.416 8H3a1 1 0 0 0-1 1v6a1 1 0 0 0 1 1h2.416a1.4 1.4 0 0 1 .997.413l3.383 3.384A.705.705 0 0 0 11 19.298z"/><path d="M16 9a5 5 0 0 1 0 6"/><path d="M19.364 18.364a9 9 0 0 0 0-12.728"/>"#,
            Self::Volume(true) => r#"<path d="M11 4.702a.7.7 0 0 0-1.203-.498L6.413 7.587A1.4 1.4 0 0 1 5.416 8H3a1 1 0 0 0-1 1v6a1 1 0 0 0 1 1h2.416a1.4 1.4 0 0 1 .997.413l3.383 3.384A.7.7 0 0 0 11 19.298z"/><path d="m16.5 14.5 5-5"/><path d="m16.5 9.5 5 5"/>"#,
            Self::Episode(false) => r#"<path d="m15 18-6-6 6-6"/>"#,
            Self::Episode(true) => r#"<path d="m9 18 6-6-6-6"/>"#,
            Self::Episodes => r#"<path d="M11 5h10"/><path d="M11 12h10"/><path d="M11 19h10"/><path d="M4 4h1v5"/><path d="M4 9h2"/><path d="M6.5 20H3.4c0-1 2.6-1.925 2.6-3.5a1.5 1.5 0 0 0-2.6-1.02"/>"#,
            Self::Subtitles => r#"<rect width="18" height="14" x="3" y="5" rx="2" ry="2"/><path d="M7 15h4M15 15h2M7 11h2M13 11h4"/>"#,
            Self::Settings => r#"<path d="M10 5H3"/><path d="M12 19H3"/><path d="M14 3v4"/><path d="M16 17v4"/><path d="M21 12h-9"/><path d="M21 19h-5"/><path d="M21 5h-7"/><path d="M8 10v4"/><path d="M8 12H3"/>"#,
            Self::Fullscreen(false) => r#"<path d="M8 3H5a2 2 0 0 0-2 2v3"/><path d="M21 8V5a2 2 0 0 0-2-2h-3"/><path d="M3 16v3a2 2 0 0 0 2 2h3"/><path d="M16 21h3a2 2 0 0 0 2-2v-3"/>"#,
            Self::Fullscreen(true) => r#"<path d="M8 3v3a2 2 0 0 1-2 2H3"/><path d="M21 8h-3a2 2 0 0 1-2-2V3"/><path d="M3 16h3a2 2 0 0 1 2 2v3"/><path d="M16 21v-3a2 2 0 0 1 2-2h3"/>"#,
} }
    fn prepare() { ICONS.get_or_init(||{ let mut images=IconCache::new();
for icon in [Self::Close, Self::Next, Self::Play, Self::Pause, Self::Skip(false), Self::Skip(true), Self::Volume(false), Self::Volume(true), Self::Episode(false), Self::Episode(true), Self::Episodes, Self::Subtitles, Self::Settings, Self::Fullscreen(false), Self::Fullscreen(true)] {
    let color=if icon==Self::Next {"black"} else {"white"};
    let fill=if icon==Self::Next {"black"} else {"none"};
    let weight=if icon==Self::Next {2.4} else {1.8};
    let svg=format!(r#"<svg xmlns="http://www.w3.org/2000/svg" width="24" height="24" viewBox="0 0 24 24" fill="{fill}" stroke="{color}" stroke-width="{weight}" stroke-linecap="round" stroke-linejoin="round">{}</svg>"#,icon.geometry());
    let Ok(tree)=resvg::usvg::Tree::from_str(&svg,&Default::default()) else {continue;};
    let sides:&[u32]=match icon {Self::Close=>&[16],Self::Play|Self::Pause=>&[23],Self::Episode(false)=>&[16,20],_=>&[20]};
    for side in sides {for scale in 1..=3 {
        let pixels=side*scale;
        let Some(mut bitmap)=resvg::tiny_skia::Pixmap::new(pixels,pixels) else {continue;};
        let zoom=pixels as f32/24.;
        resvg::render(&tree,resvg::tiny_skia::Transform::from_scale(zoom,zoom),&mut bitmap.as_mut());
        let mut bytes=bitmap.take();
        for pixel in bytes.chunks_exact_mut(4) {pixel.swap(0,2);}
        if let Some(frame)=image::RgbaImage::from_raw(pixels,pixels,bytes) {
            images.insert((icon,pixels),Arc::new(RenderImage::new(vec![image::Frame::new(frame)])));
        }
    }}
}
images }); }
    fn draw_at(self,side:f32,color:gpui::Hsla)->impl IntoElement {
        canvas(|_,_,_|(),move|b,_,window,_|{
            let pixels=side as u32*(window.scale_factor().ceil() as u32).clamp(1,3);
            if let Some(frame)=ICONS.get().and_then(|set|set.get(&(self,pixels))) {
                let _=window.paint_image(b,Default::default(),frame.clone(),0,false);
            }
        }).size(px(side)).flex_shrink_0().opacity(color.a)
    }
    fn draw(self)->impl IntoElement {self.draw_at(20.,gpui::white())}
}

fn hit_fraction(bounds: Option<Bounds<Pixels>>, position: Option<Point<Pixels>>) -> Option<f32> {
    let bounds = bounds?;
    let position = position?;
    let width = f32::from(bounds.size.width);
    (width > 0.).then(|| (f32::from(position.x - bounds.origin.x) / width).clamp(0., 1.))
}

#[derive(Clone, Copy, PartialEq)]
pub(super) enum Drag {
    Seek,
    Volume,
    Resize,
    Setting,
}

type ApplySetting = Rc<dyn Fn(&mut LocalPlayer, f32, &mut Context<LocalPlayer>)>;
struct SettingDrag {
    id: &'static str,
    bounds: Bounds<Pixels>,
    min: f32,
    max: f32,
    step: f32,
    value: f32,
    apply: ApplySetting,
}
struct Fade {
    visible: bool,
    changed: Instant,
    top: f32,
    bottom: f32,
}
impl Fade {
    fn new() -> Self {
        Self {
            visible: true,
            changed: Instant::now(),
            top: 1.,
            bottom: 1.,
        }
    }
    fn opacity(&self, start: f32, seconds: f32) -> f32 {
        let t = (self.changed.elapsed().as_secs_f32() / seconds).min(1.);
        let eased = t * t * (3. - 2. * t);
        start + ((self.visible as u8) as f32 - start) * eased
    }
    fn set(&mut self, visible: bool) -> bool {
        if self.visible == visible {
            return false;
        }
        self.top = self.opacity(self.top, TOP_FADE);
        self.bottom = self.opacity(self.bottom, BAR_FADE);
        self.changed = Instant::now();
        self.visible = visible;
        true
    }
}

pub(super) struct Chrome {
    fade: Fade,
    icons_started: bool,
    pub(super) keyboard_focus: bool,
    volume_motion: (bool,Instant,f32),
    deadline: Instant,
    timer: Option<Task<()>>,
    pub(super) single_click: Option<Task<()>>,
    drag: Option<Drag>,
    seek: Option<f32>,
    hover_time: Option<f32>,
    volume: Option<i32>,
    setting: Option<SettingDrag>,
    volume_hover: bool,
    volume_focus: gpui::FocusHandle,
    ruler: Rc<Cell<Option<Bounds<Pixels>>>>,
    panel_width: f32,
    blur: Option<gpui::Subscription>,
}
impl Chrome {
    pub(super) fn new(cx: &mut Context<LocalPlayer>) -> Self {
        Self {
            fade: Fade::new(),
            icons_started:false, keyboard_focus:false, volume_motion:(false,Instant::now(),0.),
            deadline: Instant::now(),
            timer: None,
            single_click: None,
            drag: None,
            seek: None,
            hover_time: None,
            volume: None,
            setting: None,
            volume_hover: false,
            volume_focus: cx.focus_handle().tab_index(0).tab_stop(true),
            ruler: Rc::default(),
            panel_width: PANEL_WIDTH,
            blur: None,
        }
    }
    pub(super) fn reset(&mut self) {
        self.fade = Fade::new();
        self.keyboard_focus=false;self.volume_motion=(false,Instant::now(),0.);
        self.timer = None;
        self.single_click = None;
        self.drag = None;
        self.setting = None;
        self.seek = None;
        self.hover_time = None;
        self.volume = None;
        self.volume_hover = false;
    }
}
#[derive(Default)]
pub(super) struct Previews {
    frames: VecDeque<(i64, Option<Arc<RenderImage>>)>,
    cancel: Option<Arc<AtomicBool>>,
}
impl Previews {
    pub(super) fn clear(&mut self, cx: &mut Context<LocalPlayer>) {
        if let Some(cancel) = self.cancel.take() {
            cancel.store(true, Ordering::Release);
        }
        for (_, image) in self.frames.drain(..) {
            if let Some(image) = image {
                cx.drop_image(image, None);
            }
        }
    }
}
impl Drop for Previews {
    fn drop(&mut self) {
        if let Some(cancel) = &self.cancel {
            cancel.store(true, Ordering::Release);
        }
    }
}

// Output dimensions bound both the worker buffer and the texture cache. A temp
// file avoids blocking a pipe reader during cancellation of a slow media seek.
fn preview_frame(path: &Path, second: i64, cancel: &AtomicBool) -> Option<Arc<RenderImage>> {
    use std::process::{Command, Stdio};
    static FFMPEG: OnceLock<Option<PathBuf>> = OnceLock::new();
    let binary = FFMPEG
        .get_or_init(|| {
            let platform = if cfg!(target_os = "macos") {
                "mac"
            } else if cfg!(windows) {
                "win"
            } else {
                "linux"
            };
            let name = if cfg!(windows) {
                "ffmpeg.exe"
            } else {
                "ffmpeg"
            };
            let relative = Path::new("ffmpeg").join(platform).join(name);
            let exe = std::env::current_exe().ok()?;
            let base = exe.parent()?;
            let candidates = [
                base.join("../Resources").join(&relative),
                base.join("resources").join(&relative),
                Path::new(env!("CARGO_MANIFEST_DIR"))
                    .join("../desktop/resources")
                    .join(&relative),
            ];
            candidates
                .into_iter()
                .enumerate()
                .filter(|(i, _)| *i < 2 || cfg!(debug_assertions))
                .map(|(_, path)| path)
                .chain(
                    std::env::split_paths(&std::env::var_os("PATH").unwrap_or_default())
                        .filter(|p| p.is_absolute())
                        .map(|p| p.join(name)),
                )
                .find(|p| p.is_file())
        })
        .as_ref()?;
    if cancel.load(Ordering::Acquire) || !path.is_file() {
        return None;
    }
    let mut output = tempfile::tempfile().ok()?;
    let mut child = Command::new(binary)
        .args([
            "-nostdin",
            "-loglevel",
            "error",
            "-protocol_whitelist",
            "file,pipe",
            "-threads",
            "1",
            "-ss",
        ])
        .arg(second.to_string())
        .args(["-noaccurate_seek","-skip_frame","nokey"])
        .arg("-i")
        .arg(path)
        .args([
            "-map",
            "0:v:0",
            "-frames:v",
            "1",
            "-an",
            "-sn",
            "-filter_threads",
            "1",
            "-vf",
            "scale=336:190:force_original_aspect_ratio=decrease,pad=336:190:(ow-iw)/2:(oh-ih)/2",
            "-threads",
            "1",
            "-pix_fmt",
            "bgra",
            "-f",
            "rawvideo",
            "pipe:1",
        ])
        .stdin(Stdio::null())
        .stderr(Stdio::null())
        .stdout(output.try_clone().ok()?)
        .spawn()
        .ok()?;
    let deadline = Instant::now() + Duration::from_secs(5);
    loop {
        match child.try_wait() {
            Ok(Some(status)) if status.success() => break,
            Ok(Some(_)) => return None,
            Ok(None) if Instant::now() < deadline && !cancel.load(Ordering::Acquire) => {
                std::thread::sleep(Duration::from_millis(25))
            }
            _ => {
                let _ = child.kill();
                let _ = child.wait();
                return None;
            }
        }
    }
    use std::io::{Read, Seek};
    output.rewind().ok()?;
    let mut buffer = vec![0; 336 * 190 * 4];
    output.read_exact(&mut buffer).ok()?;
    Some(Arc::new(RenderImage::new(vec![image::Frame::new(
        image::RgbaImage::from_raw(336, 190, buffer)?,
    )])))
}

#[derive(Default)]
pub(super) struct Episodes {
    rows: Vec<Episode>,
    seasons: Vec<i32>,
    selected: i32,
    scroll: gpui::UniformListScrollHandle,
}
struct Episode {
    id: String,
    title: SharedString,
    code: SharedString,
    season: i32,
    number: i32,
    available: bool,
    watched: bool,
    progress: f32,
    runtime: Option<SharedString>,
}

impl LocalPlayer {
    pub(super) fn cache_heading(&mut self, window: &Window, cx: &Context<Self>) {
        self.episode_detail = None;
        self.rating = None;
        let title = self
            .catalog
            .as_ref()
            .map(|s| s.title.as_str())
            .or_else(|| self.relay.as_ref().map(|s| s.title.as_str()))
            .or_else(|| self.path.as_deref()?.file_name()?.to_str())
            .unwrap_or("Local player");
        self.heading = title.to_owned().into();
        self.pause_title = title.to_uppercase().into();
        if let Some(catalog) = &self.catalog
            && let Some(root) = window.root::<crate::Desktop>().flatten()
        {
            let library = root.read(cx).library.read(cx);
            if let Some(item) = library.title(&catalog.id) {
                self.rating = item
                    .rating
                    .filter(|r| *r > 0.)
                    .map(|r| format!("★ {r:.1}").into());
                if let Some(series) = item.series_id.as_deref().and_then(|id| library.title(id)) {
                    self.pause_title = series.title.to_uppercase().into();
                    let code = format!(
                        "S{:02}E{:02}",
                        item.season_number(),
                        item.episode.unwrap_or(0)
                    );
                    self.episode_detail = Some(format!("{code}   {}", item.title).into());
                    self.heading = format!("{code} · {}", item.title).into();
                }
            }
        }
    }

    pub(super) fn wake_chrome(&mut self, cx: &mut Context<Self>) {
        self.chrome.deadline = Instant::now() + HIDE_DELAY;
        if self.chrome.fade.set(true) {
            cx.notify();
        }
        if self.chrome.timer.is_some() || self.state.phase != Phase::Playing {
            return;
        }
        self.chrome.timer = Some(cx.spawn(async move |this, cx| {
            let mut after = HIDE_DELAY;
            loop {
                cx.background_executor().timer(after).await;
                let Ok(Some(remaining)) = this.update(cx, |this, cx| {
                    let remaining = this
                        .chrome
                        .deadline
                        .saturating_duration_since(Instant::now());
                    if !remaining.is_zero() {
                        return Some(remaining);
                    }
                    this.chrome.timer = None;
                    if this.state.phase == Phase::Playing
                        && !this.chrome.keyboard_focus && this.chrome.drag.is_none()
                        && this.panel.is_none()
                    {
                        this.chrome.hover_time = None;
                        this.chrome.fade.set(false);
                        cx.notify();
                    }
                    None
                }) else {
                    break;
                };
                after = remaining;
            }
        }));
    }

    pub(super) fn leave_player(&mut self, window: &Window, cx: &mut Context<Self>) {
        if let Some(desktop) = window.root::<crate::Desktop>().flatten() {
            cx.defer(move |cx| {
                desktop.update(cx, |desktop, cx| {
                    if desktop.screen != crate::Screen::LocalPlayer {
                        return;
                    }
                    let screen = if !desktop.scope.is_empty() {
                        crate::Screen::Library
                    } else if desktop.setup.is_some() && !desktop.setup_hosted {
                        crate::Screen::Setup
                    } else if desktop.account.is_some() {
                        crate::Screen::Account
                    } else {
                        crate::Screen::Viewer
                    };
                    desktop.show(screen, cx);
                })
            });
        } else {
            self.clear_source(cx);
        }
    }

    fn request_preview(&mut self, cx: &mut Context<Self>) {
        let Some(fraction) = self.chrome.hover_time else {
            return;
        };
        let second = (((self.state.duration as f64 * fraction as f64) as i64)
            .min((self.state.duration - 100).max(0))
            / 2000)
            * 2;
        if self.preview.cancel.is_some()
            || self.preview.frames.iter().any(|(key, _)| *key == second)
        {
            return;
        }
        let Some(path) = self
            .path
            .clone()
            .filter(|_| self.catalog.is_none() && self.relay.is_none())
        else {
            return;
        };
        let cancel = Arc::new(AtomicBool::new(false));
        self.preview.cancel = Some(cancel.clone());
        let job_cancel = cancel.clone();
        let job = cx
            .background_executor()
            .spawn(async move { preview_frame(&path, second, &job_cancel) });
        cx.spawn(async move |this, cx| {
            let frame = job.await;
            let _ = this.update(cx, |this, cx| {
                if cancel.load(Ordering::Acquire) {
                    return;
                }
                this.preview.cancel = None;
                if this.preview.frames.len() == 12
                    && let Some((_, Some(image))) = this.preview.frames.pop_front()
                {
                    cx.drop_image(image, None);
                }
                this.preview.frames.push_back((second, frame));
                this.request_preview(cx);
                cx.notify();
            });
        })
        .detach();
    }

    fn move_pointer(&mut self, position: Point<Pixels>, window: &Window, cx: &mut Context<Self>) {
        self.chrome.keyboard_focus=false;self.wake_chrome(cx);
        if self.chrome.drag == Some(Drag::Setting) {
            if let Some(d) = &mut self.chrome.setting
                && let Some(f) = hit_fraction(Some(d.bounds), Some(position))
            {
                d.value =
                    (d.min + ((d.max - d.min) * f / d.step).round() * d.step).clamp(d.min, d.max);
                cx.notify();
            }
            return;
        }
        if self.chrome.drag == Some(Drag::Resize) {
            self.chrome.panel_width =
                (f32::from(window.viewport_size().width - position.x)).max(PANEL_WIDTH);
            cx.notify();
            return;
        }
        if self.chrome.drag == Some(Drag::Volume) {
            if let Some(f) = hit_fraction(self.chrome.ruler.get(), Some(position)) {
                self.chrome.volume = Some((f * 20.).round() as i32 * 5);
                cx.notify();
            }
            return;
        }
        let bounds = self.seek_bounds.get();
        let f = if self.state.seekable
            && (self.chrome.drag == Some(Drag::Seek)
                || bounds.is_some_and(|b| b.contains(&position)))
        {
            hit_fraction(bounds, Some(position))
        } else {
            None
        };
        if self.chrome.drag == Some(Drag::Seek) {
            self.chrome.seek = f;
        }
        if self.chrome.hover_time != f {
            self.chrome.hover_time = f;
            self.request_preview(cx);
            cx.notify();
        }
    }

    fn release_pointer(
        &mut self,
        position: Point<Pixels>,
        window: &Window,
        cx: &mut Context<Self>,
    ) {
        if self.chrome.drag.is_none() {
            return;
        }
        self.move_pointer(position, window, cx);
        match self.chrome.drag.take() {
            Some(Drag::Seek) => {
                if let Some(f) = self.chrome.seek.take() {
                    self.send(
                        Control::Seek((self.state.duration as f64 * f as f64) as i64),
                        cx,
                    );
                }
            }
            Some(Drag::Setting) => {
                if let Some(d) = self.chrome.setting.take() {
                    (d.apply)(self, d.value, cx);
                }
            }
            Some(Drag::Volume) => {
                if let Some(v) = self.chrome.volume.take() {
                    self.set_volume(v, cx);
                }
            }
            _ => {}
        }
        self.wake_chrome(cx);
        cx.notify();
    }

    fn set_volume(&mut self, level: i32, cx: &mut Context<Self>) {
        if self.state.muted && level > 0 {
            self.send(Control::Mute, cx);
        }
        self.send(Control::Volume(level.clamp(0, 100) - self.state.volume), cx);
    }

    // AppKit supplies the glass between the video and the transparent GPUI layer.
    fn glass(&self,top:bool)->Option<gpui::AnyElement> {
        #[cfg(target_os="macos")]
        if self.overlay_layout && let Some(host)=self.video_host.clone() {
            let f=&self.chrome.fade;
            let opacity=if top {f.opacity(f.top,TOP_FADE)} else {f.opacity(f.bottom,BAR_FADE)};
            return Some(canvas(move|b,w,_|host.glass(b.intersect(&w.content_mask().bounds),opacity),|_,_,_,_|{}).absolute().inset_0().into_any_element());
        }
        let _=top;
        None
    }
    fn pill(
        &self, id: &'static str,
        title: &'static str,
        cx: &Context<Self>,
        action: impl Fn(&mut Self, &mut Window, &mut Context<Self>) + 'static,
    ) -> Stateful<Div> {
        div()
            .id(id).relative().when(!matches!(id,"mute"|"next-prompt"|"close-player-panel"|"skip-marker"),|el|el.children(self.glass(matches!(id,"player-back"|"player-close"))))
            .tab_index(0)
            .flex_shrink_0()
            .h(px(40.))
            .min_w(px(40.))
            .flex()
            .items_center()
            .justify_center()
            .gap_2()
            .rounded_full()
            .bg(black(0.50))
            .cursor_pointer()
            .hover(|s| s.bg(black(0.65)))
            .active(|s| s.bg(black(0.75)))
            .focus(|s| s.border_2().border_color(theme::accent()))
            .tooltip(hint(title))
            .on_click(cx.listener(move |this, e: &gpui::ClickEvent, w, cx| {
                if e.standard_click() {
                    this.chrome.single_click = None;
                    this.wake_chrome(cx);
                    action(this, w, cx);
                    cx.stop_propagation();
                }
            }))
    }

    fn heading_bar(&self, cx: &Context<Self>) -> Div {
        div()
            .relative()
            .h(px(40.))
            .mx_6()
            .flex()
            .items_center()
            .justify_between()
            .child(
                self.pill("player-back", "Back", cx, |p, w, cx| p.leave_player(w, cx))
                    .px_3()
                    .rounded_lg()
                    .text_sm()
                    .bg(black(0.55))
                    .border_1()
                    .border_color(white(0.20))
                    .child(Icon::Episode(false).draw_at(16., gpui::white()))
                    .child("Back"),
            )
            .child(
                div().flex_1().min_w_0().flex().justify_center().child(
                    div()
                        .max_w(relative(0.75))
                        .truncate()
                        .rounded_full()
                        .border_1()
                        .border_color(theme::panel_border())
                        .bg(black(0.55))
                        .px_4()
                        .py(px(6.))
                        .text_xs()
                        .font_weight(FontWeight::MEDIUM)
                        .relative().children(self.glass(true)).child(self.heading.clone()),
                ),
            )
            .child(
                div().w(px(72.)).flex().justify_end().child(
                    self.pill("player-close", "Close player", cx, |p, w, cx| {
                        p.leave_player(w, cx)
                    })
                    .w(px(40.))
                    .rounded_lg()
                    .bg(black(0.55))
                    .border_1()
                    .border_color(white(0.20))
                    .child(Icon::Close.draw_at(16., gpui::white())),
                ),
            )
    }

    fn timeline(&self, cx: &Context<Self>) -> Stateful<Div> {
        let duration = self.state.duration;
        let fraction = |time: i64| (time as f64 / duration.max(1) as f64).clamp(0., 1.) as f32;
        let fill = self
            .chrome
            .seek
            .unwrap_or_else(|| fraction(self.state.time));
        let bounds = self.seek_bounds.clone();
        let seekable = duration > 0 && self.state.seekable;
        let marker = theme::accent().blend(white(0.55).into());
        let mut track = div()
            .relative()
            .w_full()
            .h(px(5.))
            .rounded_full()
            .overflow_hidden()
            .bg(white(0.40))
            .child(
                div()
                    .h_full()
                    .w(relative(fill))
                    .bg(theme::accent())
                    .rounded_full(),
            );
        if !self.marker_bands.is_empty() {
            let markers = self.marker_bands.clone();
            track = track.child(
                canvas(
                    |_, _, _| (),
                    move |area, _, w, _| {
                        for m in markers.iter() {
                            let x = |time: i64| {
                                area.origin.x
                                    + area.size.width
                                        * (time as f64 / duration.max(1) as f64).clamp(0., 1.)
                                            as f32
                            };
                            let start = x(m.start);
                            let end = x(m.end);
                            let played = (area.origin.x + area.size.width * fill).clamp(start, end);
                            for (left, right, color) in [
                                (start, played, gpui::Hsla::from(marker)),
                                (played, end, gpui::Hsla::from(marker).opacity(0.6)),
                            ] {
                                if right > left {
                                    w.paint_quad(gpui::fill(
                                        Bounds::new(
                                            point(left, area.origin.y),
                                            size(right - left, area.size.height),
                                        ),
                                        color,
                                    ));
                                }
                            }
                        }
                    },
                )
                .absolute()
                .size_full(),
            );
        }
        div()
            .id("playback-position")
            .group("player-seek")
            .relative()
            .w_full()
            .h(px(24.))
            .flex()
            .items_center()
            .when(seekable, |el| {
                el.tab_index(0)
                    .cursor_pointer()
                    .focus(|s| s.border_2().border_color(theme::accent()))
            })
            .child(track)
            .child(
                div()
                    .absolute()
                    .left(relative(fill))
                    .ml(px(-6.))
                    .size(px(12.))
                    .rounded_full()
                    .bg(theme::accent())
                    .opacity(if self.chrome.seek.is_some() { 1. } else { 0. })
                    .group_hover("player-seek", |s| s.opacity(1.)),
            )
            .child(
                canvas(move |area, _, _| bounds.set(Some(area)), |_, _, _, _| {})
                    .absolute()
                    .size_full(),
            )
            .when_some(self.chrome.hover_time, |bar, f| {
                let width = self
                    .seek_bounds
                    .get()
                    .map(|b| f32::from(b.size.width))
                    .unwrap_or(168.)
                    .max(1.);
                let w = width.min(168.);
                let x = (width * f - w * 0.5).clamp(0., width - w);
                let time = (duration as f64 * f as f64) as i64;
                let nearest = self
                    .preview
                    .frames
                    .iter()
                    .filter_map(|(s, img)| Some(((s * 1000 - time).abs(), img.as_ref()?)))
                    .min_by_key(|(d, _)| *d);
                bar.child(
                    div()
                        .absolute()
                        .bottom(px(36.))
                        .left(px(x))
                        .w(px(w))
                        .flex()
                        .flex_col()
                        .items_center()
                        .gap_2()
                        .child(
                            div()
                                .w_full()
                                .h(px(w * 9. / 16.))
                                .rounded_lg()
                                .border_2()
                                .border_color(white(0.8))
                                .bg(black(0.8))
                                .when_some(nearest, |el, (_, frame)| {
                                    el.child(
                                        img(frame.clone())
                                            .rounded_md()
                                            .size_full()
                                            .object_fit(gpui::ObjectFit::Contain),
                                    )
                                }),
                        )
                        .child(
                            div()
                                .rounded_full()
                                .px_3()
                                .py_1()
                                .bg(black(0.55))
                                .text_xs()
                                .font_weight(FontWeight::SEMIBOLD)
                                .child(timestamp(time)),
                        ),
                )
            })
            .on_mouse_down(
                MouseButton::Left,
                cx.listener(move |this, e: &gpui::MouseDownEvent, w, cx| {
                    if seekable {
                        this.chrome.drag = Some(Drag::Seek);
                        this.move_pointer(e.position, w, cx);
                        cx.notify();
                    }
                }),
            )
            .on_key_down(cx.listener(move |this, e: &KeyDownEvent, w, cx| {
                if !seekable
                    || (e.keystroke.modifiers.control
                        || e.keystroke.modifiers.platform
                        || e.keystroke.modifiers.alt)
                {
                    return;
                }
                let step = if e.keystroke.modifiers.shift {
                    30_000
                } else {
                    10_000
                };
                let cmd = match e.keystroke.key.as_str() {
                    "left" => Control::Skip(-step),
                    "right" => Control::Skip(step),
                    "pageup" => Control::Skip(duration / 10),
                    "pagedown" => Control::Skip(-duration / 10),
                    "home" => Control::Seek(0),
                    "end" => Control::Seek(duration),
                    _ => return,
                };
                w.prevent_default();
                cx.stop_propagation();
                this.wake_chrome(cx);
                this.send(cmd, cx);
            }))
    }

    fn volume(&mut self, window: &Window, cx: &Context<Self>) -> Stateful<Div> {
        let muted = self.state.muted || self.state.volume <= 0;
        let level = self
            .chrome
            .volume
            .unwrap_or(if muted { 0 } else { self.state.volume })
            .clamp(0, 100);
        let expanded = self.chrome.volume_hover
            || self.chrome.drag == Some(Drag::Volume)
            || self.chrome.volume_focus.contains_focused(window, cx);
        let (target,at,start)=self.chrome.volume_motion;
        let t=(at.elapsed().as_secs_f32()/0.18).min(1.);
        let extent=start+((target as u8) as f32-start)*(1.-(1.-t).powi(3));
        if target!=expanded { self.chrome.volume_motion=(expanded,Instant::now(),extent); }
        if target!=expanded || t<1. && start!=(target as u8) as f32 { window.request_animation_frame(); }
        let bounds = self.chrome.ruler.clone();
        div()
            .id("volume-group").relative().children(self.glass(false)).track_focus(&self.chrome.volume_focus).tab_stop(false)
            .group("volume")
            .flex()
            .items_center()
            .bg(black(0.5))
            .rounded_full()
            .on_hover(cx.listener(|this, on: &bool, _, cx| {
                this.chrome.volume_hover = *on;
                cx.notify();
            }))
            .child(
                self.pill(
                    "mute",
                    if muted { "Unmute (M)" } else { "Mute (M)" },
                    cx,
                    |p, _, cx| {
                        if p.state.volume == 0 {
                            p.set_volume(20, cx);
                        } else {
                            p.send(Control::Mute, cx);
                        }
                    },
                )
                .bg(gpui::transparent_black())
                .child(Icon::Volume(muted).draw()),
            )
            .child(
                div()
                    .id("volume-level")
                    .tab_index(0)
                    .cursor_pointer()
                    .h(px(30.))
                    .w(px(65.*extent)).opacity(extent)
                    .ml(px(4.*extent)).mr(px(14.*extent))
                    .rounded_full()
                    .focus(|s| s.border_2().border_color(theme::accent()))
                    .child(
                        canvas(
                            move |b, _, _| bounds.set(Some(b)),
                            move |b, _, window, _| {
                                if b.size.width < px(1.) {
                                    return;
                                }
                                let y = b.center().y;
                                let usable = (b.size.width - px(12.)).max(px(0.));
                                let left = b.origin.x + px(6.);
                                let x = left + usable * (level as f32 / 100.);
                                window.paint_quad(
                                    fill(
                                        Bounds::new(point(left, y - px(2.5)), size(usable, px(5.))),
                                        white(0.18),
                                    )
                                    .corner_radii(px(3.)),
                                );
                                window.paint_quad(
                                    fill(
                                        Bounds::new(
                                            point(left, y - px(2.5)),
                                            size(x - left, px(5.)),
                                        ),
                                        theme::accent(),
                                    )
                                    .corner_radii(px(3.)),
                                );
                                for tick in 0..=10 {
                                    window.paint_quad(fill(
                                        Bounds::new(
                                            point(left + usable * (tick as f32 / 10.), y + px(5.)),
                                            size(px(1.), px(3.)),
                                        ),
                                        white(0.4),
                                    ));
                                }
                                window.paint_quad(
                                    fill(
                                        Bounds::new(
                                            point(x - px(6.), y - px(6.)),
                                            size(px(12.), px(12.)),
                                        ),
                                        gpui::white(),
                                    )
                                    .corner_radii(px(6.)),
                                );
                            },
                        )
                        .size_full(),
                    )
                    .on_mouse_down(
                        MouseButton::Left,
                        cx.listener(|p, e: &gpui::MouseDownEvent, w, cx| {
                            p.chrome.drag = Some(Drag::Volume);
                            p.move_pointer(e.position, w, cx);
                        }),
                    )
                    .on_key_down(cx.listener(|p, e: &KeyDownEvent, w, cx| {
                        let delta = match e.keystroke.key.as_str() {
                            "left" | "down" => -5,
                            "right" | "up" => 5,
                            "home" => -100,
                            "end" => 100,
                            _ => return,
                        };
                        w.prevent_default();
                        cx.stop_propagation();
                        p.wake_chrome(cx);
                        p.set_volume(
                            if p.state.muted {
                                delta
                            } else {
                                p.state.volume + delta
                            },
                            cx,
                        );
                    })),
            )
    }

    pub(super) fn control_bar(&mut self, window: &Window, cx: &Context<Self>) -> Div {
        let paused = self.state.phase == Phase::Paused;
        let time = self
            .chrome
            .seek
            .map(|f| (self.state.duration as f64 * f as f64) as i64)
            .unwrap_or(self.state.time);
        let elapsed = if self.remaining_time {
            format!("-{}", timestamp(self.state.duration - time))
        } else {
            timestamp(time)
        };
        let fullscreen = window.is_fullscreen();
        let width = f32::from(window.viewport_size().width);
        let earlier = self.catalog.as_ref().is_some_and(|c| c.previous.is_some());
        let later = self.catalog.as_ref().is_some_and(|c| c.next.is_some());
        let mut primary = div()
            .flex()
            .flex_wrap()
            .gap_2()
            .items_center()
            .child(
                self.pill(
                    "toggle-play",
                    if paused {
                        "Play (Space)"
                    } else {
                        "Pause (Space)"
                    },
                    cx,
                    |p, _, cx| p.send(Control::Pause, cx),
                )
                .child(if paused { Icon::Play } else { Icon::Pause }.draw_at(23., gpui::white())),
            )
            .child(
                self.pill(
                    "playback-time",
                    if self.remaining_time {
                        "Show elapsed time"
                    } else {
                        "Show remaining time"
                    },
                    cx,
                    |p, _, cx| {
                        p.remaining_time = !p.remaining_time;
                        cx.notify();
                    },
                )
                .px(px(14.))
                .gap(px(6.))
                .text_xs()
                .font_weight(FontWeight::MEDIUM)
                .child(elapsed)
                .child(div().text_color(white(0.45)).child("/"))
                .child(
                    div()
                        .text_color(white(0.6))
                        .child(timestamp(self.state.duration)),
                ),
            );
        if self.state.seekable {
            for (forward, delta, label) in [
                (false, -10000, "Back 10 seconds"),
                (true, 15000, "Forward 15 seconds"),
            ] {
                primary = primary.child(
                    self.pill(label, label, cx, move |p, _, cx| {
                        p.send(Control::Skip(delta), cx)
                    })
                    .child(Icon::Skip(forward).draw()),
                );
            }
        }
        primary = primary.child(self.volume(window, cx));
        let mut secondary = div()
            .flex()
            .flex_wrap()
            .justify_end()
            .gap_2()
            .items_center()
            .when(width <= 600., |el| el.w_full());
        for (enabled, next, kind, label) in [
            (earlier, false, "previous", "Previous episode"),
            (later, true, "next", "Next episode"),
        ] {
            if enabled {
                secondary = secondary.child(
                    self.pill(kind, label, cx, move |p, _, cx| p.jump_episode(kind, cx))
                        .child(Icon::Episode(next).draw()),
                );
            }
        }
        secondary = secondary.child(
            div()
                .mx(px(2.))
                .h(px(26.))
                .w(px(2.))
                .rounded_full()
                .bg(black(0.65)),
        );
        for (panel, label, icon) in [
            (Panel::Episodes, "Episodes", Icon::Episodes),
            (Panel::Subtitles, "Subtitles", Icon::Subtitles),
            (Panel::Audio, "Playback settings", Icon::Settings),
        ] {
            if panel == Panel::Episodes && !earlier && !later && self.episode_detail.is_none() {
                continue;
            }
            let selected = self.panel == Some(panel)
                || (panel == Panel::Audio && self.panel == Some(Panel::Video));
            secondary = secondary.child(
                self.pill(label, label, cx, move |p, w, cx| {
                    p.toggle_panel(panel, w, cx)
                })
                .when(selected, |s| s.bg(black(0.65)))
                .child(icon.draw())
                .when(panel == Panel::Episodes && width > 900., |s| {
                    s.px(px(10.)).text_sm().child("Episodes")
                }),
            );
        }
        secondary = secondary.child(
            self.pill(
                "player-fullscreen",
                if fullscreen {
                    "Exit fullscreen (F)"
                } else {
                    "Fullscreen (F)"
                },
                cx,
                |_, w, _| w.toggle_fullscreen(),
            )
            .child(Icon::Fullscreen(fullscreen).draw()),
        );
        div()
            .flex()
            .flex_col()
            .px_3()
            .pb_3()
            .pt(px(32.))
            .gap(px(2.))
            .bg(linear_gradient(
                180.,
                linear_color_stop(black(0.), 0.),
                linear_color_stop(black(0.55), 1.),
            ))
            .child(self.timeline(cx))
            .child(
                div()
                    .flex()
                    .flex_wrap()
                    .gap_3()
                    .items_center()
                    .justify_between()
                    .child(primary)
                    .child(secondary),
            )
    }

    fn toggle_panel(&mut self, panel: Panel, window: &mut Window, cx: &mut Context<Self>) {
        let close = self.panel == Some(panel)
            || (panel == Panel::Audio && self.panel == Some(Panel::Video));
        self.panel = (!close).then_some(panel);
        self.subtitle_panel = None;
        self.subtitle_events = None;
        self.chrome.hover_time = None;
        self.chrome.single_click = None;
        if self.panel == Some(Panel::Episodes) {
            self.load_episodes(window, cx);
        }
        self.focus.focus(window);
        self.wake_chrome(cx);
        cx.notify();
    }

    fn load_episodes(&mut self, window: &Window, cx: &Context<Self>) {
        let Some(session) = &self.catalog else { return };
        if self.episode_list.rows.is_empty()
            && let Some(root) = window.root::<crate::Desktop>().flatten()
        {
            let lib = root.read(cx).library.read(cx);
            if let Some(series) = lib.title(&session.id).and_then(|ep| ep.series_id.as_ref()) {
                self.episode_list.rows = lib
                    .download_catalog()
                    .into_iter()
                    .filter_map(|(id, title)| {
                        let ep = lib.title(&id)?;
                        if ep.series_id.as_ref() != Some(series) {
                            return None;
                        }
                        let season = ep.season_number();
                        let number = ep.episode?;
                        Some(Episode {
                            id,
                            title: title.into(),
                            code: format!("S{season:02}E{number:02}").into(),
                            season,
                            number,
                            available: ep.available,
                            watched: ep.watched || ep.completed,
                            progress: ep.progress(),
                            runtime: ep
                                .duration
                                .filter(|d| *d > 0.)
                                .map(|d| format!("{}m", (d / 60.).round() as u32).into()),
                        })
                    })
                    .collect();
                self.episode_list
                    .rows
                    .sort_by_key(|ep| (ep.season, ep.number));
                self.episode_list.seasons =
                    self.episode_list.rows.iter().map(|ep| ep.season).collect();
                self.episode_list.seasons.dedup();
            }
        }
        if let Some((index, ep)) = self
            .episode_list
            .rows
            .iter()
            .enumerate()
            .find(|(_, e)| e.id == session.id)
        {
            self.episode_list.selected = ep.season;
            self.episode_list
                .scroll
                .scroll_to_item(index, gpui::ScrollStrategy::Center);
        }
    }

    fn episode_row(&self, index: usize, cx: &Context<Self>) -> Stateful<Div> {
        let ep = &self.episode_list.rows[index];
        let current = self.catalog.as_ref().is_some_and(|c| c.id == ep.id);
        let progress = if current {
            self.state.time as f32 / self.state.duration.max(1) as f32
        } else {
            ep.progress
        };
        let id = ep.id.clone();
        div()
            .id(("episode-row", index))
            .h(px(96.))
            .px_5()
            .py_3()
            .flex()
            .items_center()
            .gap(px(14.))
            .when(ep.available, |s| {
                s.tab_index(0)
                    .cursor_pointer()
                    .hover(|s| s.bg(theme::control_veil()))
                    .focus(|s| s.border_2().border_color(theme::accent()))
                    .on_click(cx.listener(move |p, e: &gpui::ClickEvent, w, cx| {
                        if !e.standard_click() {
                            return;
                        }
                        if current {
                            p.toggle_panel(Panel::Episodes, w, cx);
                            return;
                        }
                        if let Some(root) = w.root::<crate::Desktop>().flatten() {
                            let id = id.clone();
                            cx.defer(move |cx| {
                                root.update(cx, |d, cx| {
                                    d.handle_library_action(&crate::LibraryAction::Play(id), cx)
                                })
                            });
                        }
                    }))
            })
            .when(!ep.available, |el| el.opacity(0.3))
            .child(
                div()
                    .relative()
                    .w(px(128.))
                    .h(px(72.))
                    .flex_shrink_0()
                    .rounded_lg()
                    .bg(theme::surface_3())
                    .flex()
                    .items_center()
                    .justify_center()
                    .child(if current {
                        "▶".to_owned()
                    } else if ep.watched {
                        "✓".to_owned()
                    } else {
                        ep.code.to_string()
                    })
                    .when_some(ep.runtime.clone(), |el, time| {
                        el.child(
                            div()
                                .absolute()
                                .bottom(px(6.))
                                .right(px(6.))
                                .px(px(6.))
                                .rounded_md()
                                .bg(black(0.75))
                                .text_size(px(11.))
                                .child(time),
                        )
                    })
                    .when(progress > 0. && !ep.watched, |el| {
                        el.child(
                            div()
                                .absolute()
                                .bottom_0()
                                .h(px(3.))
                                .left_0()
                                .w(relative(progress.clamp(0., 1.)))
                                .bg(theme::accent()),
                        )
                    }),
            )
            .child(
                div()
                    .min_w_0()
                    .flex_1()
                    .flex()
                    .flex_col()
                    .gap_1()
                    .child(
                        div()
                            .text_xs()
                            .text_color(theme::muted())
                            .child(ep.code.clone()),
                    )
                    .child(
                        div()
                            .text_sm()
                            .font_weight(FontWeight::SEMIBOLD)
                            .truncate()
                            .child(ep.title.clone()),
                    ),
            )
    }

    fn section(label: &'static str, content: impl IntoElement) -> Div {
        div()
            .flex()
            .flex_col()
            .gap_2()
            .child(
                div()
                    .text_xs()
                    .font_weight(FontWeight::SEMIBOLD)
                    .child(label),
            )
            .child(content)
    }
    pub(super) fn segment(
        id: impl Into<ElementId>,
        label: impl Into<SharedString>,
        selected: bool,
        cx: &Context<Self>,
        select: impl Fn(&mut Self, &mut Window, &mut Context<Self>) + 'static,
    ) -> Stateful<Div> {
        Self::button(id, label, cx, select)
            .flex_1()
            .px(px(4.))
            .text_center()
            .text_size(px(13.))
            .font_weight(FontWeight::MEDIUM)
            .bg(if selected { gpui::white() } else { black(0.) })
            .text_color(if selected { gpui::black() } else { white(0.75) })
            .hover(move |s| s.bg(if selected { gpui::white() } else { white(0.14) }))
    }

    fn track_row(
        id: impl Into<ElementId>,
        name: impl Into<SharedString>,
        selected: bool,
        cx: &Context<Self>,
        select: impl Fn(&mut Self, &mut Window, &mut Context<Self>) + 'static,
    ) -> Stateful<Div> {
        div()
            .id(id)
            .tab_index(0)
            .w_full()
            .px_3()
            .py_2()
            .flex()
            .items_center()
            .gap_2()
            .text_xs()
            .when(selected, |el| el.bg(theme::accent_alpha(0.25)))
            .cursor_pointer()
            .hover(|s| s.bg(theme::control_veil()))
            .focus(|s| s.border_1().border_color(theme::accent()))
            .child(
                div()
                    .size(px(10.))
                    .rounded_full()
                    .flex_shrink_0()
                    .bg(if selected {
                        theme::accent()
                    } else {
                        theme::muted()
                    }),
            )
            .child(div().truncate().child(name.into()))
            .on_click(cx.listener(move |p, e: &gpui::ClickEvent, w, cx| {
                if e.standard_click() {
                    select(p, w, cx);
                }
            }))
    }

    fn tracks(&self, audio: bool, cx: &Context<Self>) -> Div {
        let (name, selected, tracks) = if audio {
            ("Audio track", self.state.audio_id, &self.state.audio)
        } else {
            (
                "Subtitle track",
                self.state.subtitle_id,
                &self.state.subtitles,
            )
        };
        let mut list = div()
            .rounded_lg()
            .overflow_hidden()
            .bg(theme::control_veil())
            .child(Self::track_row(
                ("off", audio as usize),
                "Off",
                selected < 0 && (audio || self.text_tracks.active.is_none()),
                cx,
                move |p, _, cx| {
                    if !audio {
                        p.text_tracks.active = None;
                    }
                    p.send(
                        if audio {
                            Control::Audio(-1)
                        } else {
                            Control::Subtitles(-1)
                        },
                        cx,
                    )
                },
            ));
        for (id, title) in tracks.iter().filter(|(id, _)| *id >= 0) {
            let id = *id;
            list = list.child(Self::track_row(
                ("track", id as u32),
                title.clone(),
                id == selected && (audio || self.text_tracks.active.is_none()),
                cx,
                move |p, _, cx| {
                    if !audio {
                        p.text_tracks.active = None;
                        p.remembered_subtitle = Some(id);
                    }
                    p.send(
                        if audio {
                            Control::Audio(id)
                        } else {
                            Control::Subtitles(id)
                        },
                        cx,
                    );
                },
            ));
        }
        if !audio {
            for (i, track) in self.text_tracks.tracks.iter().enumerate() {
                list = list.child(Self::track_row(
                    ("text-track", i),
                    track.name.clone(),
                    self.text_tracks.active == Some(i),
                    cx,
                    move |p, _, cx| p.select_text_track(i, cx),
                ));
            }
        }
        if !tracks.iter().any(|(id, _)| *id >= 0) && (audio || self.text_tracks.tracks.is_empty()) {
            list = list.child(
                div()
                    .px_3()
                    .py_2()
                    .text_xs()
                    .text_color(theme::muted())
                    .child(if audio {
                        "No audio tracks found"
                    } else {
                        "No subtitle tracks found"
                    }),
            );
        }
        Self::section(name, list)
    }

    pub(super) fn slider(
        &self,
        id: &'static str,
        label: &'static str,
        current: f32,
        min: f32,
        max: f32,
        step: f32,
        formatted: String,
        cx: &Context<Self>,
        apply: impl Fn(&mut Self, f32, &mut Context<Self>) + 'static,
    ) -> Div {
        let value = self
            .chrome
            .setting
            .as_ref()
            .filter(|s| s.id == id)
            .map_or(current, |s| s.value);
        let frac = ((value - min) / (max - min)).clamp(0., 1.);
        let bounds = Rc::new(Cell::new(None));
        let measure = bounds.clone();
        let apply: ApplySetting = Rc::new(apply);
        let keyboard = apply.clone();
        div()
            .rounded_lg()
            .bg(theme::control_veil())
            .p_3()
            .child(
                div()
                    .flex()
                    .justify_between()
                    .text_xs()
                    .child(label)
                    .child(formatted),
            )
            .child(
                div()
                    .id(id)
                    .tab_index(0)
                    .relative()
                    .h(px(28.))
                    .flex()
                    .items_center()
                    .cursor_pointer()
                    .rounded_md()
                    .focus(|s| s.border_2().border_color(theme::accent()))
                    .child(
                        div()
                            .w_full()
                            .h(px(5.))
                            .rounded_full()
                            .bg(white(0.20))
                            .child(
                                div()
                                    .h_full()
                                    .w(relative(frac))
                                    .rounded_full()
                                    .bg(theme::accent()),
                            ),
                    )
                    .child(
                        div()
                            .absolute()
                            .left(relative(frac))
                            .ml(px(-6.))
                            .size(px(12.))
                            .rounded_full()
                            .bg(gpui::white()),
                    )
                    .child(
                        canvas(move |b, _, _| measure.set(Some(b)), |_, _, _, _| {})
                            .absolute()
                            .size_full(),
                    )
                    .on_mouse_down(
                        MouseButton::Left,
                        cx.listener(move |p, e: &gpui::MouseDownEvent, w, cx| {
                            if let Some(bounds) = bounds.get() {
                                p.chrome.drag = Some(Drag::Setting);
                                p.chrome.setting = Some(SettingDrag {
                                    id,
                                    bounds,
                                    min,
                                    max,
                                    step,
                                    value,
                                    apply: apply.clone(),
                                });
                                p.move_pointer(e.position, w, cx);
                            }
                        }),
                    )
                    .on_key_down(cx.listener(move |p, e: &KeyDownEvent, w, cx| {
                        let v = match e.keystroke.key.as_str() {
                            "left" | "down" => current - step,
                            "right" | "up" => current + step,
                            "home" => min,
                            "end" => max,
                            _ => return,
                        };
                        keyboard(p, v.clamp(min, max), cx);
                        w.prevent_default();
                        cx.stop_propagation();
                    })),
            )
    }

    fn delay_setting(&self, audio: bool, cx: &Context<Self>) -> Div {
        let custom = !audio && self.text_tracks.active.is_some();
        let value = if audio {
            self.state.audio_delay
        } else if custom {
            self.text_tracks.delay_ms
        } else {
            self.state.subtitle_delay
        };
        let range = if audio { 5000 } else { 10000 };
        Self::section(
            if audio {
                "Audio delay"
            } else {
                "Subtitle timing"
            },
            self.slider(
                if audio { "audio-sync" } else { "subtitle-sync" },
                "Sync",
                value as f32,
                -(range as f32),
                range as f32,
                50.,
                format!("{:+.2} s", value as f64 / 1000.),
                cx,
                move |p, new, cx| {
                    if custom {
                        p.text_tracks.delay_ms = new as i64;
                        cx.notify();
                    } else {
                        let current = if audio {
                            p.state.audio_delay
                        } else {
                            p.state.subtitle_delay
                        };
                        p.send(
                            Control::Delay {
                                audio,
                                offset: new as i64 - current,
                            },
                            cx,
                        );
                    }
                },
            ),
        )
    }

    fn player_panel(&self, panel: Panel, window: &Window, cx: &Context<Self>) -> Div {
        let settings = matches!(panel, Panel::Audio | Panel::Video);
        let online = self.subtitle_panel.is_some();
        let heading = match panel {
            Panel::Episodes if !self.episode_list.rows.is_empty() => self.pause_title.to_string(),
            Panel::Episodes => "Episodes".to_owned(),
            Panel::Subtitles => "Subtitles".to_owned(),
            _ => "Playback settings".to_owned(),
        };
        let mut header = div()
            .px_5()
            .py_4()
            .flex()
            .flex_col()
            .gap_3()
            .border_b_1()
            .border_color(theme::panel_border())
            .child(
                div()
                    .flex()
                    .items_center()
                    .justify_between()
                    .gap_3()
                    .child(
                        div()
                            .min_w_0()
                            .truncate()
                            .text_base()
                            .font_weight(FontWeight::SEMIBOLD)
                            .child(heading),
                    )
                    .child(
                        self.pill("close-player-panel", "Close panel", cx, |p, w, cx| {
                            p.panel = None;
                            p.subtitle_events = None;
                            p.subtitle_panel = None;
                            p.focus.focus(w);
                            p.wake_chrome(cx);
                            cx.notify();
                        })
                        .size(px(28.))
                        .min_w(px(28.))
                        .bg(black(0.))
                        .child(Icon::Close.draw_at(16., white(0.7))),
                    ),
            );
        if settings || panel == Panel::Subtitles {
            let mut tabs = div()
                .flex()
                .p(px(2.))
                .gap(px(2.))
                .rounded_lg()
                .bg(white(0.08));
            if settings {
                for (tab, label) in [(Panel::Audio, "Audio"), (Panel::Video, "Video")] {
                    tabs = tabs.child(Self::segment(
                        label,
                        label,
                        panel == tab,
                        cx,
                        move |p, _, cx| {
                            p.panel = Some(tab);
                            cx.notify();
                        },
                    ));
                }
            } else {
                tabs = tabs
                    .child(Self::segment(
                        "tracks-tab",
                        "Subtitles",
                        !online,
                        cx,
                        |p, _, cx| {
                            p.subtitle_panel = None;
                            p.subtitle_events = None;
                            cx.notify();
                        },
                    ))
                    .child(Self::segment(
                        "online-tab",
                        "Open Subtitles",
                        online,
                        cx,
                        |p, _, cx| p.open_subtitles(false, cx),
                    ));
            }
            header = header.child(tabs);
        }
        let mut body = div()
            .id(("player-panel-body", panel as usize))
            .min_h_0()
            .flex_1()
            .overflow_y_scroll().restrict_scroll_axis()
            .p_5()
            .flex()
            .flex_col()
            .gap_5()
            .text_sm();
        match panel {
            Panel::Episodes => {
                let count = self.episode_list.rows.len();
                if count > 0 {
                    header = header.child(
                        div()
                            .text_size(px(11.))
                            .text_color(theme::muted())
                            .child(format!("{count} episodes")),
                    );
                }
                if self.episode_list.seasons.len() > 1 {
                    let mut tabs = div()
                        .id("episode-seasons")
                        .flex()
                        .overflow_x_scroll().restrict_scroll_axis()
                        .gap_2();
                    for &season in &self.episode_list.seasons {
                        tabs = tabs.child(
                            Self::segment(
                                ("season", season as u32),
                                format!("S{season}"),
                                season == self.episode_list.selected,
                                cx,
                                move |p, _, cx| {
                                    p.episode_list.selected = season;
                                    let index = p
                                        .episode_list
                                        .rows
                                        .partition_point(|ep| ep.season < season);
                                    p.episode_list
                                        .scroll
                                        .scroll_to_item_strict(index, gpui::ScrollStrategy::Top);
                                    cx.notify();
                                },
                            )
                            .flex_shrink_0(),
                        );
                    }
                    header = header.child(tabs);
                }
                if let Some(session) = &self.catalog {
                    if count == 0 {
                        for (kind, label) in [
                            ("previous", session.previous.as_ref()),
                            ("next", session.next.as_ref()),
                        ] {
                            if let Some(label) = label {
                                body = body.child(Self::button(
                                    kind,
                                    label.clone(),
                                    cx,
                                    move |p, _, cx| p.jump_episode(kind, cx),
                                ));
                            }
                        }
                    }
                    if session.next.is_some() {
                        header = header.child(
                            Self::button(
                                "autoplay",
                                if session.saving_autoplay {
                                    "Saving autoplay…"
                                } else if session.autoplay {
                                    "Autoplay on"
                                } else {
                                    "Autoplay off"
                                },
                                cx,
                                |p, _, cx| {
                                    if let Some(s) = &mut p.catalog
                                        && !s.saving_autoplay
                                    {
                                        s.saving_autoplay = true;
                                        let kind = if s.autoplay {
                                            "autoplayOff"
                                        } else {
                                            "autoplayOn"
                                        };
                                        p.report(kind, cx);
                                        cx.notify();
                                    }
                                },
                            )
                            .text_xs(),
                        );
                    }
                }
            }
            Panel::Audio => {
                body = body
                    .child(self.tracks(true, cx))
                    .child(self.delay_setting(true, cx))
            }
            Panel::Video => {
                let mut speeds = div()
                    .flex()
                    .gap(px(2.))
                    .p(px(2.))
                    .rounded_lg()
                    .bg(theme::control_veil());
                for (i, rate) in SPEEDS.into_iter().enumerate() {
                    speeds = speeds.child(Self::segment(
                        ("speed", i),
                        format!("{rate}x"),
                        (self.state.speed - rate).abs() < 0.01,
                        cx,
                        move |p, _, cx| p.send(Control::Rate(rate), cx),
                    ));
                }
                body = body
                    .child(Self::section("Playback speed", speeds))
                    .when(!SPEEDS.contains(&self.state.speed), |b| {
                        b.child(Self::button(
                            "reset-rate",
                            format!("{}x · Reset", self.state.speed),
                            cx,
                            |p, _, cx| p.send(Control::Rate(1.), cx),
                        ))
                    })
                    .child(self.chapter_controls(cx))
                    .when_some(self.chapter_page, |b, page| {
                        b.child(self.chapter_picker(page, cx))
                    })
                    .child(Self::button("open-file", "Open file", cx, |p, _, cx| {
                        p.pick(false, cx)
                    }))
                    .child(Self::button("stop", "Stop", cx, |p, _, cx| {
                        p.deactivate(cx);
                        p.state = Default::default();
                    }));
            }
            Panel::Subtitles => {
                if let Some(online) = &self.subtitle_panel {
                    body = body.child(online.clone());
                } else {
                    body = body
                        .child(self.tracks(false, cx))
                        .child(Self::button(
                            "open-subtitles",
                            "Open subtitle file",
                            cx,
                            |p, _, cx| p.pick(true, cx),
                        ))
                        .when(
                            self.relay.as_ref().is_some_and(|s| s.subtitles.is_some()),
                            |b| {
                                b.child(Self::button(
                                    "addon-subtitles",
                                    "Add-on subtitles",
                                    cx,
                                    |p, _, cx| p.open_subtitles(true, cx),
                                ))
                            },
                        );
                }
                body = body
                    .child(self.delay_setting(false, cx))
                    .child(self.appearance_controls(cx));
            }
        }
        let width = self
            .chrome
            .panel_width
            .min(f32::from(window.viewport_size().width) * 0.4);
        let mut tray = div()
            .relative()
            .h_full()
            .w(px(width))
            .min_h_0()
            .flex_shrink_0()
            .flex()
            .flex_col()
            .bg(theme::surface())
            .border_l_1()
            .border_color(theme::panel_border())
            .shadow_2xl()
            .child(header);
        if panel == Panel::Episodes && !self.episode_list.rows.is_empty() {
            tray = tray.child(
                gpui::uniform_list(
                    "player-episodes",
                    self.episode_list.rows.len(),
                    cx.processor(|p, range: std::ops::Range<usize>, _, cx| {
                        range.map(|i| p.episode_row(i, cx)).collect()
                    }),
                )
                .track_scroll(self.episode_list.scroll.clone())
                .flex_1()
                .min_h_0(),
            );
        } else {
            tray = tray.child(body);
        }
        tray.child(
            div()
                .id("resize-panel")
                .absolute()
                .left(px(-6.))
                .top_0()
                .bottom_0()
                .w(px(12.))
                .cursor(gpui::CursorStyle::ResizeColumn)
                .flex()
                .items_center()
                .justify_center()
                .group("panel-edge")
                .child(
                    div()
                        .w(px(4.))
                        .h(px(48.))
                        .rounded_full()
                        .bg(theme::accent_alpha(0.7))
                        .opacity(0.)
                        .group_hover("panel-edge", |s| s.opacity(1.)),
                )
                .on_mouse_down(
                    MouseButton::Left,
                    cx.listener(|p, _, _, cx| {
                        p.chrome.drag = Some(Drag::Resize);
                        cx.notify();
                    }),
                ),
        )
    }

    fn prompts(&self, cx: &Context<Self>) -> Option<Stateful<Div>> {
        let remaining = self.state.duration.saturating_sub(self.state.time);
        if self.chrome.seek.is_none()
            && self.catalog.as_ref().is_some_and(|c| c.next.is_some())
            && self.state.duration > 0
            && remaining <= 20_000
        {
            let progress = 1. - (remaining as f32 / 20_000.).clamp(0., 1.);
            return Some(
                self.pill("next-prompt", "Play next episode", cx, |p, _, cx| {
                    p.jump_episode("next", cx)
                })
                .relative()
                .overflow_hidden()
                .h(px(56.))
                .px_8()
                .gap(px(10.))
                .bg(gpui::white())
                .hover(|s| s.bg(white(0.92)))
                .child(
                    div()
                        .absolute()
                        .top_0()
                        .bottom_0()
                        .left_0()
                        .w(relative(progress))
                        .bg(black(0.18)),
                )
                .child(
                    div()
                        .relative()
                        .font_weight(FontWeight::BOLD)
                        .text_color(gpui::black())
                        .child("Next Episode"),
                )
                .child(Icon::Next.draw_at(20., gpui::black())),
            );
        }
        let (label, _) = self.active_skip()?;
        Some(
            self.pill("skip-marker", label, cx, |p, _, cx| {
                if let Some((_, end)) = p.active_skip() {
                    if end >= p.state.duration - 1500
                        && p.catalog.as_ref().is_some_and(|s| s.next.is_some())
                    {
                        p.state.time = p.state.duration;
                        p.jump_episode("next", cx);
                    } else {
                        p.send(Control::Seek(end), cx);
                    }
                }
            })
            .bg(black(0.75))
            .border_1()
            .border_color(white(0.25))
            .px_5()
            .text_sm()
            .font_weight(FontWeight::SEMIBOLD)
            .hover(|s| s.bg(gpui::white()).text_color(gpui::black()))
            .child(label),
        )
    }

    pub(super) fn render_player(
        &mut self,
        active: bool,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> Div {
        #[cfg(target_os="macos")]
        if let Some(host)=&self.video_host {host.begin();}
        if !self.chrome.icons_started {
            self.chrome.icons_started=true;
            let work=cx.background_executor().spawn(async { Icon::prepare(); });
            cx.spawn(async move |this,cx|{work.await;let _=this.update(cx,|_,cx|cx.notify());}).detach();
        }
        if self.chrome.blur.is_none() {
            self.chrome.blur = Some(cx.observe_window_activation(window, |p, w, cx| {
                if !w.is_window_active() {
                    p.chrome.drag = None;
                    p.chrome.setting = None;
                    p.chrome.seek = None;
                    p.chrome.volume = None;
                    p.chrome.hover_time = None;
                    p.chrome.single_click = None;
                }
                p.wake_chrome(cx);
                cx.notify();
            }));
        }
        let overlay = self.overlay_layout || !cfg!(target_os = "macos") || self.surface.is_none();
        let top = self.chrome.fade.opacity(self.chrome.fade.top, TOP_FADE);
        let bottom = self.chrome.fade.opacity(self.chrome.fade.bottom, BAR_FADE);
        if (0. < top && top < 1.) || (0. < bottom && bottom < 1.) {
            window.request_animation_frame();
        }
        let paused = active && self.state.phase == Phase::Paused;
        let loading = active && matches!(self.state.phase, Phase::Opening | Phase::Buffering);
        let top_inset = if cfg!(target_os = "macos") {
            if window.is_fullscreen() { 44. } else { 40. }
        } else {
            24.
        };
        let mut movie = div()
            .id("player-picture")
            .relative()
            .min_h_0()
            .min_w_0()
            .flex_1()
            .flex()
            .items_center()
            .justify_center()
            .when(!overlay || !active, |el| el.bg(gpui::black()))
            .on_click(cx.listener(move |p, event: &gpui::ClickEvent, w, cx| {
                if !active || !event.standard_click() {
                    return;
                }
                p.chrome.single_click = None;
                p.focus.focus(w);
                p.wake_chrome(cx);
                if p.panel.is_some() {
                    p.panel = None;
                    p.subtitle_panel = None;
                    p.subtitle_events = None;
                    cx.notify();
                    return;
                }
                if event.click_count() == 2 {
                    w.toggle_fullscreen();
                    return;
                }
                if event.click_count() != 1 {
                    return;
                }
                p.chrome.single_click = Some(cx.spawn(async move |this, cx| {
                    cx.background_executor()
                        .timer(Duration::from_millis(500))
                        .await;
                    let _ = this.update(cx, |p, cx| p.send(Control::Pause, cx));
                }));
            }));
        if let Some(surface) = self.surface.clone() {
            if cfg!(target_os = "macos") {
                movie = movie.child(
                    canvas(
                        move |b, w, _| surface.layout(b.intersect(&w.content_mask().bounds)),
                        |_, _, _, _| {},
                    )
                    .size_full(),
                );
            } else {
                movie = movie.child("Video opens in the VLC playback window.");
            }
        } else if self.path.is_some() {
            let label = if self.state.phase != Phase::Ended && self.state.time > 0 {
                format!("Resume at {}", timestamp(self.state.time))
            } else {
                "Play file".into()
            };
            movie = movie.child(Self::button("play-file", label, cx, |p, _, cx| {
                p.pending = true;
                cx.notify();
            }));
        } else if !self.catalog.as_ref().is_some_and(|s| s.seeking) {
            movie = movie.child(Self::button("open-media", "Open file", cx, |p, _, cx| {
                p.pick(false, cx)
            }));
        }
        let mut pane = div()
            .relative()
            .flex()
            .flex_col()
            .min_w_0()
            .min_h_0()
            .flex_1()
            .overflow_hidden();
        if !overlay && top > 0. {
            pane = pane.child(div().h(px(top_inset + 44.)).flex_shrink_0());
        }
        pane = pane.child(movie);
        if cfg!(target_os="macos") && !window.is_fullscreen() && self.overlay_layout {
            pane=pane.child(div().absolute().top_0().left_0().right_0().h(px(44.)).window_control_area(gpui::WindowControlArea::Drag));
        }
        let mut below = div().flex().flex_col().flex_shrink_0();
        if paused {
            let mut title = div()
                .flex()
                .flex_col()
                .gap_2()
                .max_w(px(672.))
                .text_color(theme::text())
                .child(
                    div()
                        .text_size(px(if f32::from(window.viewport_size().width) >= 640. {
                            48.
                        } else {
                            36.
                        }))
                        .line_height(relative(1.))
                        .font_weight(FontWeight::BLACK)
                        .child(self.pause_title.clone()),
                )
                .when_some(self.episode_detail.clone(), |el, detail| {
                    el.child(
                        div()
                            .text_size(px(24.))
                            .font_weight(FontWeight::SEMIBOLD)
                            .child(detail),
                    )
                })
                .when_some(self.rating.clone(), |el, r| {
                    el.child(div().text_sm().font_weight(FontWeight::BOLD).child(r))
                });
            if overlay {
                title = title.absolute().left_6().bottom(px(144.));
            }
            let pause = div()
                .when(overlay, |el| {
                    el.absolute().inset_0().bg(linear_gradient(
                        180.,
                        linear_color_stop(black(0.15), 0.),
                        linear_color_stop(black(0.65), 0.75),
                    ))
                })
                .when(!overlay, |el| el.px_6())
                .child(title)
                .with_animation(
                    "pause-in",
                    Animation::new(Duration::from_millis(250)).with_easing(gpui::ease_in_out),
                    |el, t| el.opacity(t),
                );
            if overlay {
                pane = pane.child(pause);
            } else {
                below = below.child(pause);
            }
        }
        if let Some(cue) = self.subtitle_overlay(window, overlay, self.chrome.fade.visible) {
            if overlay {
                pane = pane.child(cue);
            } else {
                below = below.child(cue);
            }
        }
        if active && let Some(prompt) = self.prompts(cx) {
            let row = div()
                .flex()
                .justify_end()
                .when(overlay, |el| {
                    el.absolute().right_8().bottom(px(
                        if self.chrome.fade.visible || self.active_skip().is_some() {
                            128.
                        } else {
                            64.
                        },
                    ))
                })
                .when(!overlay, |el| el.pr_8())
                .child(prompt);
            if overlay {
                pane = pane.child(row);
            } else {
                below = below.child(row);
            }
        }
        if let Some(notice) = &self.notice {
            below = below.child(
                div()
                    .px_6()
                    .py_2()
                    .text_sm()
                    .bg(black(0.75))
                    .child(notice.clone()),
            );
        } else if loading || self.state.phase == Phase::Ended {
            let status = match self.state.phase {
                Phase::Opening => "Opening…",
                Phase::Buffering => "Buffering…",
                Phase::Ended => "Playback finished",
                _ => "",
            };
            below = below.child(
                div()
                    .text_center()
                    .py_1()
                    .text_sm()
                    .text_color(theme::muted())
                    .child(status),
            );
        }
        if active && bottom > 0. {
            if !overlay && self.chrome.hover_time.is_some() {
                below = below.child(div().h(px(115.)));
            }
            below = below.child(self.control_bar(window, cx).opacity(bottom));
        } else {
            self.seek_bounds.set(None);
        }
        pane = pane.child(below.when(overlay, |el| el.absolute().bottom_0().left_0().right_0()));
        if !self.chrome.fade.visible && self.focus.contains_focused(window,cx) && !self.focus.is_focused(window) { self.focus.focus(window); }
        if top > 0. {
            pane = pane.child(
                div()
                    .absolute()
                    .top(px(top_inset))
                    .left_0()
                    .right_0()
                    .opacity(top)
                    .child(self.heading_bar(cx)),
            );
        }
        let mut root = div()
            .id("local-player")
            .track_focus(&self.focus)
            .tab_group()
            .relative()
            .flex_1()
            .min_h_0()
            .size_full()
            .flex()
            .when(!overlay || !active, |el| el.bg(gpui::black()))
            .text_color(theme::text())
            .on_key_down(cx.listener(|p, e, w, cx| p.key_down(e, w, cx)))
            .on_mouse_move(cx.listener(move |p, e: &gpui::MouseMoveEvent, w, cx| {
                if active {
                    p.move_pointer(e.position, w, cx);
                }
            }))
            .on_mouse_up(
                MouseButton::Left,
                cx.listener(|p, e: &gpui::MouseUpEvent, w, cx| {
                    p.release_pointer(e.position, w, cx)
                }),
            )
            .on_mouse_up_out(
                MouseButton::Left,
                cx.listener(|p, e: &gpui::MouseUpEvent, w, cx| {
                    p.release_pointer(e.position, w, cx)
                }),
            )
            .child(pane);
        if let Some(panel) = self.panel {
            root = root.child(self.player_panel(panel, window, cx).when(overlay,|s|s.absolute().right_0().top_0().bottom_0().occlude()).with_animation(
                "player-tray-in",
                Animation::new(Duration::from_millis(220)).with_easing(gpui::ease_out_quint()),
                move |el, t| if overlay {el.opacity(t).right(px((t-1.)*28.))} else {el.opacity(t).relative().left(px((1.-t)*28.))},
            ));
        }
        #[cfg(target_os="macos")]
        if self.overlay_layout && let Some(host)=self.video_host.clone() {
            root=root.child(canvas(move|_,_,_|host.finish_frame(),|_,_,_,_|{}).absolute());
        }
        div().size_full().flex().child(root)
    }
}
