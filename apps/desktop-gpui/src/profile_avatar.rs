use std::{collections::VecDeque, sync::Arc};

use base64::Engine;
use gpui::{App, Asset, Global, ImageCacheError, ImageSource, RenderImage, SharedString, Window};
use image::{Frame, RgbaImage};
use smallvec::smallvec;

// The SVGs retain DiceBear's embedded attribution and CC BY 4.0 license.
macro_rules! glyphs {
    ($($id:literal),*) => {[$(include_str!(concat!("../assets/profiles/glyph-", $id, ".svg"))),*]}
}
const GLYPHS: [&str; 12] = glyphs!(
    "01", "02", "03", "04", "05", "06", "07", "08", "09", "10", "11", "12"
);
pub(crate) const AVATARS: [&str; 12] = [
    "glyph-01", "glyph-02", "glyph-03", "glyph-04", "glyph-05", "glyph-06", "glyph-07", "glyph-08",
    "glyph-09", "glyph-10", "glyph-11", "glyph-12",
];
pub(crate) const COLORS: [(&str, &str); 8] = [
    ("ember", "#f97316"),
    ("gold", "#f59e0b"),
    ("crimson", "#dc3f4f"),
    ("ocean", "#207ce5"),
    ("violet", "#8551dc"),
    ("teal", "#24a9a1"),
    ("rose", "#de3d72"),
    ("slate", "#64748b"),
];

#[derive(Clone, Eq, PartialEq, Hash)]
enum Art {
    Glyph(usize, &'static str),
    Upload(SharedString),
}

#[derive(Clone, Eq, PartialEq, Hash)]
struct Avatar {
    art: Art,
    pixels: u32,
}

type Loaded = Result<Arc<RenderImage>, ImageCacheError>;

impl Asset for Avatar {
    type Source = Self;
    type Output = Loaded;

    fn load(source: Self, _: &mut App) -> impl Future<Output = Loaded> + Send + 'static {
        async move {
            let pixels = source.pixels;
            let rgba = match source.art {
                Art::Glyph(index, color) => {
                    let svg = GLYPHS[index].replace("#f97316", color);
                    let tree = resvg::usvg::Tree::from_str(&svg, &Default::default())?;
                    let mut pixmap =
                        resvg::tiny_skia::Pixmap::new(pixels, pixels).ok_or_else(|| {
                            ImageCacheError::Asset("Invalid avatar dimensions".into())
                        })?;
                    let scale = resvg::tiny_skia::Transform::from_scale(
                        pixels as f32 / tree.size().width(),
                        pixels as f32 / tree.size().height(),
                    );
                    resvg::render(&tree, scale, &mut pixmap.as_mut());
                    RgbaImage::from_raw(pixels, pixels, pixmap.take()).unwrap()
                }
                Art::Upload(url) => {
                    let (_, data) = url.split_once(',').ok_or_else(invalid_upload)?;
                    let bytes = base64::engine::general_purpose::STANDARD
                        .decode(data)
                        .map_err(|_| invalid_upload())?;
                    let reader = || {
                        image::ImageReader::new(std::io::Cursor::new(&bytes)).with_guessed_format()
                    };
                    let (w, h) = reader()?.into_dimensions()?;
                    if w == 0 || h == 0 || w > 2048 || h > 2048 {
                        return Err(invalid_upload());
                    }
                    let bitmap = reader()?.decode()?;
                    bitmap
                        .resize_to_fill(pixels, pixels, image::imageops::FilterType::Triangle)
                        .to_rgba8()
                }
            };
            let mut bgra = rgba;
            for pixel in bgra.pixels_mut() {
                pixel.0.swap(0, 2);
            }
            Ok(Arc::new(RenderImage::new(smallvec![Frame::new(bgra)])))
        }
    }
}

fn invalid_upload() -> ImageCacheError {
    ImageCacheError::Asset("Invalid profile image".into())
}

// GPUI caches Asset tasks for the lifetime of the app. Evict cold sizes during
// live resizing, including their atlas entries, without flushing visible avatars.
const CACHE_BYTES: usize = 16 * 1024 * 1024;
#[derive(Default)]
struct Recent {
    keys: VecDeque<Avatar>,
    bytes: usize,
}
impl Global for Recent {}

impl Avatar {
    fn bytes(&self) -> usize {
        4 * (self.pixels as usize).pow(2)
            + match &self.art {
                Art::Glyph(..) => 0,
                Art::Upload(url) => url.len(),
            }
    }

    fn load_cached(&self, window: &mut Window, cx: &mut App) -> Option<Loaded> {
        let cache = cx.default_global::<Recent>();
        if let Some(index) = cache.keys.iter().position(|key| key == self) {
            let key = cache.keys.remove(index).unwrap();
            cache.keys.push_back(key);
        } else {
            cache.bytes += self.bytes();
            cache.keys.push_back(self.clone());
            while cx.global::<Recent>().bytes > CACHE_BYTES {
                let cache = cx.global_mut::<Recent>();
                let old = cache.keys.pop_front().unwrap();
                cache.bytes -= old.bytes();
                if let Some(Ok(image)) = window.get_asset::<Self>(&old, cx) {
                    cx.drop_image(image, Some(window));
                }
                cx.remove_asset::<Self>(&old);
            }
        }
        window.use_asset::<Self>(self, cx)
    }
}

/// Render at device resolution. An upload's shared backing store is also used by
/// the editor preview and never copied while laying out the grid.
pub(crate) fn shared_image_sized(avatar: &SharedString, color: &str, pixels: u32) -> ImageSource {
    if is_upload(avatar) {
        return source(Art::Upload(avatar.clone()), pixels);
    }
    image_sized(avatar, color, pixels)
}

fn is_upload(avatar: &str) -> bool {
    avatar.len() <= 350_000
        && (avatar.starts_with("data:image/png;base64,")
            || avatar.starts_with("data:image/jpeg;base64,"))
}

pub fn color_hex(color: &str) -> &'static str {
    COLORS
        .iter()
        .find(|(key, _)| *key == color)
        .unwrap_or(&COLORS[0])
        .1
}

pub fn image_sized(avatar: &str, color: &str, pixels: u32) -> ImageSource {
    let art = if is_upload(avatar) {
        Art::Upload(SharedString::new(avatar))
    } else {
        let index = avatar
            .strip_prefix("glyph-")
            .or_else(|| avatar.strip_prefix("weave-"))
            .and_then(|v| v.parse::<usize>().ok())
            .and_then(|n| n.checked_sub(1))
            .unwrap_or(0)
            % GLYPHS.len();
        Art::Glyph(index, color_hex(color))
    };
    source(art, pixels)
}

fn source(art: Art, pixels: u32) -> ImageSource {
    let key = Avatar {
        art,
        pixels: pixels.clamp(16, 1024),
    };
    ImageSource::from(move |window: &mut Window, cx: &mut App| key.load_cached(window, cx))
}

pub fn image(avatar: &str, color: &str) -> ImageSource {
    image_sized(avatar, color, 352)
}

/// Electron crops uploads to a 256px square. Limit input before decoding.
pub(crate) fn prepare_upload(path: std::path::PathBuf) -> anyhow::Result<SharedString> {
    use anyhow::{Context, ensure};
    use std::io::{Cursor, Read};

    const MAX_BYTES: u64 = 10 * 1024 * 1024;
    let mut bytes = Vec::new();
    std::fs::File::open(path)?
        .take(MAX_BYTES + 1)
        .read_to_end(&mut bytes)?;
    ensure!(
        bytes.len() as u64 <= MAX_BYTES,
        "Choose an image smaller than 10 MB."
    );
    let mut reader = image::ImageReader::new(Cursor::new(bytes)).with_guessed_format()?;
    ensure!(
        matches!(
            reader.format(),
            Some(image::ImageFormat::Jpeg | image::ImageFormat::Png | image::ImageFormat::WebP)
        ),
        "Choose a PNG, JPEG or WebP image."
    );
    let mut limits = image::Limits::default();
    limits.max_alloc = Some(128 * 1024 * 1024);
    limits.max_image_width = Some(16384);
    limits.max_image_height = Some(16384);
    reader.limits(limits);
    let image = reader.decode().context("That image could not be opened.")?;
    let side = image.width().min(image.height());
    ensure!(side > 0, "That image is empty.");
    let square = image
        .crop_imm(
            (image.width() - side) / 2,
            (image.height() - side) / 2,
            side,
            side,
        )
        .resize_exact(256, 256, image::imageops::FilterType::Lanczos3);
    let mut png = Cursor::new(Vec::new());
    square.write_to(&mut png, image::ImageFormat::Png)?;
    let mut url = String::from("data:image/png;base64,");
    base64::engine::general_purpose::STANDARD.encode_string(png.into_inner(), &mut url);
    ensure!(
        url.len() <= 350_000,
        "That image is too complex. Try a smaller image."
    );
    Ok(url.into())
}
